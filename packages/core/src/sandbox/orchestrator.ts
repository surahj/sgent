import { randomBytes } from 'node:crypto'
import Docker from 'dockerode'
import type { SandboxContext } from '../types.js'
import type { SessionRepo } from '../db/repo.js'
import { createReadFileStateCache } from '../tools/sandbox/read-file-state.js'
import { SandboxRpcClientImpl } from './rpc-client.js'
import { ContainerPool, resolveInstanceId } from './pool.js'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { Hibernator, removeUnreferencedSnapshots, workspaceVolumeName } from './hibernation.js'

const DEFAULT_IMAGE = process.env['SGENT_SANDBOX_IMAGE'] ?? 'sgent-sandbox:local'
const RPC_PORT = 7700
const READY_POLL_INTERVAL_MS = 250
const READY_MAX_ATTEMPTS = 40 // 10s total

// Env vars forwarded from the host into every sandbox container: only what the
// deploy tool (wrangler, run inside the sandbox) needs. Everything in here is
// readable by any code the agent runs — installed packages included.
const ENV_PASSTHROUGH = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'] as const

// Model-provider keys stay on the server, which is the only place that calls
// the model. A container that still carries one (made before v1.0) is
// replaced on its next start; its workspace volume is kept.
export const PROVIDER_KEY_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
] as const

export function hasProviderKey(env: string[] | undefined): boolean {
  return (env ?? []).some((e) => PROVIDER_KEY_VARS.some((k) => e.startsWith(`${k}=`)))
}

export interface OrchestratorOptions {
  image?: string
  memoryBytes?: number
  cpus?: number
  poolSize?: number
  idleMs?: number
  /** Pre-v1.0 snapshot files (legacy wakes and cleanup only; sleep writes none). */
  snapshotDir?: string
  dataDir?: string
  /** When provided, enables hibernation. Required for idle-based hibernation. */
  sessionRepo?: SessionRepo
  /**
   * Docker network the sandboxes join (default: SGENT_SANDBOX_NETWORK). Set
   * when the backend itself runs in a container on that network: sandboxes
   * then publish no ports and are reached by container name. Unset, each
   * sandbox publishes its RPC and preview ports on 127.0.0.1.
   */
  sandboxNetwork?: string
  /** Labels this backend's containers and volumes (default: `<dataDir>/instance.id`). */
  instanceId?: string
  docker?: Docker
  /**
   * How sandboxes reach the internet in network mode (default:
   * SGENT_EGRESS_MODE, else `filtered`). `filtered`/`strict`: only through
   * `egressProxy` (the proxy enforces the mode). `open`: also joined to
   * `egressDirectNetwork`, unfiltered. Ignored in published mode (`make dev`).
   */
  egressMode?: EgressMode
  /** Proxy URL for filtered/strict (default: SGENT_EGRESS_PROXY, e.g. http://egress:3128). */
  egressProxy?: string
  /** Network with internet access joined in open mode (default: SGENT_EGRESS_DIRECT_NETWORK). */
  egressDirectNetwork?: string
}

export type EgressMode = 'filtered' | 'strict' | 'open'
const EGRESS_MODES: readonly EgressMode[] = ['filtered', 'strict', 'open']
const NO_PROXY = 'localhost,127.0.0.1,::1'

/** A fresh per-container secret for the RPC agent. */
const newRpcToken = (): string => randomBytes(32).toString('hex')

/** SGENT_RPC_TOKEN from a container's environment, if it has one. */
export function rpcTokenOf(env: string[] | undefined | null): string | undefined {
  const entry = env?.find((e) => e.startsWith('SGENT_RPC_TOKEN='))
  return entry ? entry.slice('SGENT_RPC_TOKEN='.length) || undefined : undefined
}

/** Where to dial a sandbox service, and the Host header a preview should send. */
export interface SandboxAddress {
  host: string
  port: number
}
export interface PreviewUpstream extends SandboxAddress {
  hostHeader: string
}

/** SGENT_SANDBOX_NETWORK names a network Docker doesn't have. */
export class SandboxNetworkError extends Error {
  override readonly name = 'SandboxNetworkError'
}

/** The sandbox image is missing locally and could not be pulled. */
export class SandboxImageError extends Error {
  override readonly name = 'SandboxImageError'
}

const PULL_LOG_INTERVAL_MS = 10_000

export const sandboxContainerName = (sessionId: string): string => `sgent-${sessionId}`

interface ContainerSession {
  containerId: string
  /** Published RPC port on 127.0.0.1; 0 in network mode. */
  hostPort: number
  /** Where the RPC client dials. */
  rpc: SandboxAddress
  // Container's IP on whichever Docker network it joined. Used by Caddy on
  // Linux Docker to route preview traffic directly to the dev server.
  containerIp: string
  // Map from container preview port → host port that Docker bound it to.
  // Used on macOS Docker Desktop where bridge IPs aren't routable from the
  // host — Caddy must proxy via 127.0.0.1:<host_port> instead.
  previewHostPorts: Record<number, number>
  ctx: SandboxContext
}

export class SandboxOrchestrator {
  private docker = new Docker()
  private sessions = new Map<string, ContainerSession>()
  readonly image: string
  private readonly memoryBytes: number
  private readonly nanoCpus: number
  private pool: ContainerPool | null = null
  private hibernator: Hibernator | null = null
  /** ensureContainer lock: prevents double-restores for the same session */
  private ensuring = new Map<string, Promise<SandboxContext>>()
  /** reconnectExisting lock: one RPC client per surviving container */
  private reconnecting = new Map<string, Promise<SandboxContext | null>>()
  private hibernatedListeners = new Set<(sessionId: string) => void>()
  private restoredListeners = new Set<(sessionId: string, ctx: SandboxContext) => void>()
  /** Containers kept by cleanupStale (session still in the DB): sessionId → containerId. */
  private preserved = new Map<string, string>()
  /** Set from opts or boot(); destroySession needs it even if boot never ran. */
  private snapshotDir: string
  /** Network mode when set (see OrchestratorOptions.sandboxNetwork). */
  readonly sandboxNetwork: string | undefined
  private instanceIdValue: string | undefined

  constructor(private readonly opts: OrchestratorOptions = {}) {
    this.image = opts.image ?? DEFAULT_IMAGE
    this.snapshotDir = opts.snapshotDir ?? process.env['SGENT_SNAPSHOT_DIR'] ?? 'data/snapshots'
    this.memoryBytes = opts.memoryBytes ?? 2 * 1024 * 1024 * 1024
    this.nanoCpus = (opts.cpus ?? 2) * 1_000_000_000
    this.sandboxNetwork = opts.sandboxNetwork ?? (process.env['SGENT_SANDBOX_NETWORK'] || undefined)
    if (opts.docker) this.docker = opts.docker
    this.instanceIdValue = opts.instanceId
    const mode = opts.egressMode ?? (process.env['SGENT_EGRESS_MODE']?.trim() || 'filtered')
    if (!EGRESS_MODES.includes(mode as EgressMode)) {
      throw new Error(`SGENT_EGRESS_MODE must be one of ${EGRESS_MODES.join(', ')} (got: ${mode})`)
    }
    this.egressMode = mode as EgressMode
    this.egressProxy = opts.egressProxy ?? (process.env['SGENT_EGRESS_PROXY']?.trim() || undefined)
    this.egressDirectNetwork = opts.egressDirectNetwork ?? (process.env['SGENT_EGRESS_DIRECT_NETWORK']?.trim() || undefined)
  }

  readonly egressMode: EgressMode
  readonly egressProxy: string | undefined
  readonly egressDirectNetwork: string | undefined

  /**
   * What a container was created for, as a label: a container made for
   * another egress setup (mode changed in .env) is replaced, not reused.
   */
  get egressLabel(): string {
    if (!this.sandboxNetwork) return 'host'
    if (this.egressMode === 'open') return `open:${this.egressDirectNetwork ?? ''}`
    return `${this.egressMode}:${this.egressProxy ?? 'none'}`
  }

  /** Proxy settings for a sandbox's environment (network mode, filtered/strict). */
  egressEnv(): string[] {
    if (!this.sandboxNetwork || this.egressMode === 'open' || !this.egressProxy) return []
    const p = this.egressProxy
    return [
      `HTTP_PROXY=${p}`, `HTTPS_PROXY=${p}`, `http_proxy=${p}`, `https_proxy=${p}`,
      `NO_PROXY=${NO_PROXY}`, `no_proxy=${NO_PROXY}`,
      // Node's fetch/http ignore the proxy variables without this (Node >= 22.21).
      'NODE_USE_ENV_PROXY=1',
      // ...which prints an "experimental" warning on every node command; the
      // agent reads that output, so keep it clean.
      'NODE_OPTIONS=--disable-warning=UNDICI-EHPA',
    ]
  }

  /** Why a container can't be reused as is (made before RPC tokens, or for another egress setup), or null. */
  private staleReason(info: Docker.ContainerInspectInfo): string | null {
    if (!rpcTokenOf(info.Config?.Env)) return 'no RPC token'
    if ((info.Config?.Labels?.['sgent.egress'] ?? 'host') !== this.egressLabel) return 'other egress setup'
    if (hasProviderKey(info.Config?.Env)) return 'model API keys in its environment'
    return null
  }

  /**
   * This backend's id, stamped on its containers and volumes so two backends
   * on one Docker (a dev stack and a Compose stack) leave each other alone.
   * Resolved lazily: cleanupStale runs before boot().
   */
  get instanceId(): string {
    this.instanceIdValue ??= resolveInstanceId(this.opts.dataDir ?? 'data')
    return this.instanceIdValue
  }

  /** True if a container's labels say another backend owns it. */
  private ownedByOther(labels: Record<string, string> | undefined): boolean {
    const owner = labels?.['sgent.instance']
    return owner !== undefined && owner !== this.instanceId
  }

  /** In network mode, fail with a readable error if the network doesn't exist. */
  async checkSandboxNetwork(): Promise<void> {
    const name = this.sandboxNetwork
    if (!name) return
    try {
      await this.docker.getNetwork(name).inspect()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/no such network|not found|404/i.test(msg)) {
        throw new SandboxNetworkError(
          `SGENT_SANDBOX_NETWORK=${name}, but Docker has no network with that name. ` +
          `docker-compose.yml creates it; outside Compose, run \`docker network create ${name}\` or unset SGENT_SANDBOX_NETWORK.`,
        )
      }
      throw err
    }
  }

  /**
   * Pull the sandbox image if Docker doesn't have it (a fresh `docker compose
   * up`: the image is ~800 MB, so progress is logged every 10 s). Throws
   * SandboxImageError if the pull fails; other errors (Docker down) propagate.
   */
  async ensureImage(): Promise<'present' | 'pulled'> {
    try {
      await this.docker.getImage(this.image).inspect()
      return 'present'
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/no such image|not found|404/i.test(msg)) throw err
    }
    const image = this.image
    console.log(`[sandbox] image ${image} not found locally; pulling it (first start only)…`)
    const started = Date.now()
    try {
      const stream = await this.docker.pull(image)
      await new Promise<void>((resolve, reject) => {
        const layers = new Map<string, { current: number; total: number }>()
        let lastLog = Date.now()
        this.docker.modem.followProgress(
          stream,
          (err: Error | null) => (err ? reject(err) : resolve()),
          (ev: { id?: string; progressDetail?: { current?: number; total?: number } }) => {
            const d = ev.progressDetail
            if (ev.id && d?.total) layers.set(ev.id, { current: d.current ?? 0, total: d.total })
            if (Date.now() - lastLog < PULL_LOG_INTERVAL_MS) return
            lastLog = Date.now()
            let cur = 0
            let tot = 0
            for (const l of layers.values()) { cur += l.current; tot += l.total }
            const mb = (n: number): string => (n / 1e6).toFixed(0)
            console.log(`[sandbox] pulling ${image}: ${tot ? `${mb(cur)} / ${mb(tot)} MB` : 'starting'} (${Math.round((Date.now() - started) / 1000)} s)`)
          },
        )
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new SandboxImageError(
        `Could not pull the sandbox image ${image}: ${msg}. ` +
        'Check the network connection and the image name (SGENT_SANDBOX_IMAGE), ' +
        'or build it locally with `make build-sandbox` and set SGENT_SANDBOX_IMAGE=sgent-sandbox:local.',
      )
    }
    console.log(`[sandbox] pulled ${image} in ${Math.round((Date.now() - started) / 1000)} s`)
    return 'pulled'
  }

  /** Subnets of the sandbox network (network mode), e.g. for refusing its clients elsewhere. */
  async sandboxSubnets(): Promise<string[]> {
    if (!this.sandboxNetwork) return []
    const info = (await this.docker.getNetwork(this.sandboxNetwork).inspect()) as { IPAM?: { Config?: Array<{ Subnet?: string }> | null } }
    return (info.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => Boolean(s))
  }

  /**
   * One-time boot: sweep stale containers, start pool, start hibernator.
   * Called once by the server entrypoint or tests.
   */
  async boot(dataDir = 'data'): Promise<void> {
    await this.checkSandboxNetwork()
    await this.ensureImage()
    if (this.sandboxNetwork) {
      if (this.egressMode === 'open' && !this.egressDirectNetwork) {
        console.warn('[sandbox] SGENT_EGRESS_MODE=open but SGENT_EGRESS_DIRECT_NETWORK is unset: sandboxes have no internet access')
      } else if (this.egressMode !== 'open' && !this.egressProxy) {
        console.warn(`[sandbox] SGENT_EGRESS_MODE=${this.egressMode} but SGENT_EGRESS_PROXY is unset: sandboxes have no internet access`)
      } else {
        console.log(`[sandbox] egress: ${this.egressMode}${this.egressMode === 'open' ? ` (direct via ${this.egressDirectNetwork})` : ` via ${this.egressProxy}`}`)
      }
    }
    this.instanceIdValue ??= resolveInstanceId(this.opts.dataDir ?? dataDir)
    const poolSize = this.opts.poolSize ?? parseInt(process.env['SGENT_POOL_SIZE'] ?? '2', 10)
    const idleMs = this.opts.idleMs ?? parseInt(process.env['SGENT_HIBERNATE_IDLE_MS'] ?? '600000', 10)
    const snapshotDir = this.opts.snapshotDir ?? (process.env['SGENT_SNAPSHOT_DIR'] ?? `${dataDir}/snapshots`)
    this.snapshotDir = snapshotDir
    if (process.env['SGENT_SNAPSHOT_MAX_BYTES']) {
      console.warn('[hibernation] SGENT_SNAPSHOT_MAX_BYTES is no longer used: sleeping sessions keep their workspace volume, no snapshot is written')
    }
    if (this.opts.sessionRepo) {
      try {
        for (const name of removeUnreferencedSnapshots(this.opts.sessionRepo, snapshotDir)) {
          console.log(`[hibernation] removed unreferenced snapshot ${name}`)
        }
      } catch (err) {
        console.warn('[hibernation] snapshot cleanup skipped:', err instanceof Error ? err.message : err)
      }
    }

    if (poolSize > 0) {
      this.pool = new ContainerPool({
        size: poolSize,
        image: this.image,
        instanceId: this.instanceId,
        network: this.sandboxNetwork,
        docker: this.docker,
        memoryBytes: this.memoryBytes,
        nanoCpus: this.nanoCpus,
      })
      await this.pool.start()
    }

    if (this.opts.sessionRepo && idleMs > 0) {
      this.hibernator = new Hibernator({
        docker: this.docker,
        repo: this.opts.sessionRepo,
        idleMs,
        snapshotDir,
        onHibernated: (sessionId) => {
          const s = this.sessions.get(sessionId)
          if (s) {
            s.ctx.rpcClient?.close()
            this.sessions.delete(sessionId)
          }
          this.preserved.delete(sessionId)
          this.notifyHibernated(sessionId)
        },
      })
      // Containers that survived a backend restart were never tracked, so
      // one nobody reopened stayed up forever. Start their idle clocks now.
      for (const [sessionId, containerId] of this.preserved) {
        if (!this.sessions.has(sessionId)) this.hibernator.track(sessionId, containerId)
      }
      this.hibernator.start()
    }
  }

  /**
   * Subscribe to hibernation restores. The listener gets the new container's
   * context; everything that ran in the old one (dev servers) is gone.
   */
  onSessionRestored(listener: (sessionId: string, ctx: SandboxContext) => void): () => void {
    this.restoredListeners.add(listener)
    return () => this.restoredListeners.delete(listener)
  }

  private notifyRestored(sessionId: string, ctx: SandboxContext): void {
    for (const listener of this.restoredListeners) {
      try {
        listener(sessionId, ctx)
      } catch (err) {
        console.warn('[orchestrator] restore listener failed:', err instanceof Error ? err.message : err)
      }
    }
  }

  /**
   * Subscribe to hibernations. Holders of a session's SandboxContext must
   * drop it here: its RPC client is closed, its processes are dead, and the
   * restored container gets new host ports. Returns an unsubscribe function.
   */
  onSessionHibernated(listener: (sessionId: string) => void): () => void {
    this.hibernatedListeners.add(listener)
    return () => this.hibernatedListeners.delete(listener)
  }

  /**
   * A session whose container is gone (Docker restarted, `make down`, a
   * stopped container that was replaced) keeps its workspace in its volume,
   * so it is effectively asleep: mark it hibernated so the next visit wakes
   * it and restarts its dev servers, like any hibernated session. Returns
   * false when the volume is gone too (nothing to wake) or there is no DB.
   */
  async markAsleepIfVolume(sessionId: string): Promise<boolean> {
    const repo = this.opts.sessionRepo
    if (!repo || this.sessions.has(sessionId)) return false
    try {
      await this.docker.getVolume(workspaceVolumeName(sessionId)).inspect()
    } catch {
      return false
    }
    repo.setHibernatedAt(sessionId, Date.now())
    repo.setStatus(sessionId, 'hibernated')
    this.preserved.delete(sessionId)
    this.notifyHibernated(sessionId)
    return true
  }

  /** Fan a hibernation out to listeners. Public so tests can simulate one. */
  notifyHibernated(sessionId: string): void {
    for (const listener of this.hibernatedListeners) {
      try {
        listener(sessionId)
      } catch (err) {
        console.warn('[orchestrator] hibernation listener failed:', err instanceof Error ? err.message : err)
      }
    }
  }

  /**
   * Sweep sgent-managed containers from a prior crashed/orphaned process.
   * Pass `preserveSessionIds` to skip containers whose session still exists
   * in the DB — this lets containers survive backend restarts (tsx --watch)
   * so running dev servers don't die every time a backend source file changes.
   */
  async cleanupStale(preserveSessionIds?: Set<string>): Promise<number> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: ['sgent.managed=true'] },
    })
    let removed = 0
    for (const info of containers) {
      // Another backend's (e.g. a Compose stack next to `make dev`). Unlabelled
      // ones predate instance labels and are treated as ours, as before.
      if (this.ownedByOther(info.Labels)) continue
      // Skip containers for sessions that are still tracked in the DB.
      const sessionId = info.Labels?.['sgent.session']
      if (sessionId && preserveSessionIds?.has(sessionId)) {
        if (info.State === 'running') this.preserved.set(sessionId, info.Id)
        continue
      }
      try {
        const c = this.docker.getContainer(info.Id)
        if (info.State === 'running') {
          await c.stop({ t: 1 }).catch(() => undefined)
        }
        await c.remove({ force: true })
        removed++
      } catch {
        // best effort
      }
    }
    return removed
  }

  /**
   * Ensure a live container exists for the session. Handles three cases:
   *   1. Already running in memory → return existing ctx
   *   2. Session is hibernated in DB → wake it on its workspace volume
   *   3. Fresh session → start a new container (using pool if warm)
   *
   * Concurrent calls for the same sessionId share a single Promise.
   */
  async ensureContainer(sessionId: string): Promise<SandboxContext> {
    // Let a concurrent reconnectExisting finish first, or both would attach
    // their own RPC client to the same container.
    await this.reconnecting.get(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing) return existing.ctx

    const inFlight = this.ensuring.get(sessionId)
    if (inFlight) return inFlight

    const p = this._doEnsure(sessionId)
    this.ensuring.set(sessionId, p)
    try {
      return await p
    } finally {
      this.ensuring.delete(sessionId)
    }
  }

  private async _doEnsure(sessionId: string): Promise<SandboxContext> {
    // A container from an older sandbox image keeps running old RPC-agent
    // code. Put it to sleep (container removed, volume kept) so the wake
    // below creates a current one on the same volume; its dev servers are
    // restarted by the restore listeners.
    await this.migrateIfStale(sessionId)

    // Check DB status for hibernated sessions
    const dbRow = this.opts.sessionRepo?.get(sessionId)
    if (dbRow?.status === 'hibernated' && this.hibernator) {
      // Wake: start a container on the session's volume
      await this.hibernator.restore(sessionId, async () => {
        await this.startSession(sessionId)
        const s = this.sessions.get(sessionId)!
        return { containerId: s.containerId }
      })
      // startSession already registered in this.sessions
      const s = this.sessions.get(sessionId)
      if (s) {
        this.notifyRestored(sessionId, s.ctx)
        return s.ctx
      }
    }

    // Try to reconnect to an existing container (e.g., after a backend restart
    // that preserved the container because the session was still in the DB).
    const reconnected = await this.tryReconnectContainer(sessionId)
    if (reconnected) return reconnected

    return this.startSession(sessionId)
  }

  /**
   * If the session's running container was created from an image other than
   * the current sandbox image, hibernate it so the wake that follows uses the
   * current one. Hibernation only removes the container — the workspace
   * volume is reused — so this costs one container create.
   */
  private async migrateIfStale(sessionId: string): Promise<void> {
    if (!this.hibernator) return
    let info: Docker.ContainerInspectInfo
    let currentImageId: string
    try {
      info = await this.docker.getContainer(`sgent-${sessionId}`).inspect()
      if (info.State.Status !== 'running') return
      currentImageId = (await this.docker.getImage(this.image).inspect()).Id
    } catch {
      return // no container, or the image is unknown locally
    }
    const stale = info.Image !== currentImageId ? 'an outdated sandbox image' : this.staleReason(info)
    if (!stale) return
    console.log(`[orchestrator] session ${sessionId} has ${stale}; replacing its container (workspace kept)`)
    const res = await this.hibernator.hibernate(sessionId, info.Id)
    if (!res.ok) console.warn(`[orchestrator] migration of ${sessionId} skipped: ${res.reason}`)
  }

  /**
   * Reattach to the session's container only if it is already running (e.g.
   * it survived a backend restart). Never starts or restores one — callers
   * use this to look, not to wake a session up. Returns null if there is none.
   */
  async reconnectExisting(sessionId: string): Promise<SandboxContext | null> {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing.ctx
    const ensuring = this.ensuring.get(sessionId)
    if (ensuring) return ensuring.catch(() => null)
    const pending = this.reconnecting.get(sessionId)
    if (pending) return pending
    const p = this.tryReconnectContainer(sessionId)
    this.reconnecting.set(sessionId, p)
    try {
      return await p
    } finally {
      this.reconnecting.delete(sessionId)
    }
  }

  /**
   * Try to reconnect to a container that already exists but isn't tracked in
   * this.sessions (e.g., we restarted the backend but not the container).
   * Returns null if no live container is found.
   */
  private async tryReconnectContainer(sessionId: string): Promise<SandboxContext | null> {
    try {
      const container = this.docker.getContainer(sandboxContainerName(sessionId))
      const info = await container.inspect()
      if (this.ownedByOther(info.Config?.Labels)) return null

      const addr = info.State.Status === 'running' ? this.readAddress(sessionId, info) : null
      const stale = addr ? this.staleReason(info) : null
      if (!addr || stale) {
        // Stopped (Docker or the host restarted), created in the other
        // network mode, before RPC tokens, or for another egress setup.
        // It can't be used, and its name would block the replacement:
        // remove it. The volume keeps /workspace.
        const why = !addr ? `${info.State.Status}${info.State.Status === 'running' ? ', other network mode' : ''}` : stale
        console.log(`[orchestrator] replacing unusable container for session ${sessionId} (${why})`)
        await this.killById(info.Id)
        return null
      }

      const rpcClient = await this.waitForRpc(addr.rpc.host, addr.rpc.port, rpcTokenOf(info.Config.Env))
      const ac = new AbortController()
      const ctx: SandboxContext = {
        type: 'sandbox-rpc',
        rpcClient,
        abortSignal: ac.signal,
        readFileStateCache: createReadFileStateCache(),
      }

      this.sessions.set(sessionId, { containerId: container.id, ...addr, ctx })

      if (this.hibernator) {
        this.hibernator.track(sessionId, container.id)
      }

      console.log(`[orchestrator] reconnected to existing container for session ${sessionId}`)
      return ctx
    } catch {
      return null
    }
  }

  /** Signal activity for a session — resets the idle hibernation timer. */
  trackActivity(sessionId: string): void {
    this.hibernator?.trackActivity(sessionId)
  }

  /**
   * Explicitly hibernate a session (e.g. on user request or in tests).
   * Cleans up in-memory state via the onHibernated callback.
   */
  async hibernateSession(sessionId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const s = this.sessions.get(sessionId)
    if (!s) return { ok: false, reason: 'session not active' }
    if (!this.hibernator) return { ok: false, reason: 'hibernation not configured' }
    return this.hibernator.hibernate(sessionId, s.containerId)
  }

  async startSession(sessionId: string): Promise<SandboxContext> {
    const ac = new AbortController()

    // Try to reuse a warm container (image layers already loaded)
    const warm = this.pool?.acquire()

    // Kill the warm container (it used tmpfs /workspace) and start a proper
    // session container with a named volume. The benefit: image layers cached.
    if (warm) {
      void this.killById(warm.id) // fire-and-forget; don't block session start
    }

    // Pre-publish the canonical preview port (3000) so Caddy on the host
    // can reach the dev server via 127.0.0.1:<host_port>. On macOS Docker
    // Desktop, container bridge IPs aren't routable from the host — only
    // published ports are reachable. The system prompt requires the agent
    // to bind dev servers on port 3000 specifically so this single mapping
    // covers every preview.
    const sandboxEnv = ENV_PASSTHROUGH
      .filter((k) => process.env[k])
      .map((k) => `${k}=${process.env[k]}`)

    // Create the volume explicitly so it carries labels cleanup can match.
    // A no-op that returns the existing volume (labels unchanged) if it exists.
    await this.docker.createVolume({
      Name: workspaceVolumeName(sessionId),
      Labels: { 'sgent.managed': 'true', 'sgent.session': sessionId, 'sgent.instance': this.instanceId },
    })

    // Network mode: reached by container name on the shared network, so no
    // published ports and every preview port is reachable, not just 3000.
    const network = this.sandboxNetwork
    const rpcToken = newRpcToken()
    const container = await this.docker.createContainer({
      Image: this.image,
      name: sandboxContainerName(sessionId),
      Labels: {
        'sgent.managed': 'true',
        'sgent.session': sessionId,
        'sgent.instance': this.instanceId,
        'sgent.egress': this.egressLabel,
        'sgent.created': new Date().toISOString(),
      },
      Env: [
        ...sandboxEnv,
        `SGENT_RPC_TOKEN=${rpcToken}`,
        ...(network ? ['RPC_HOST=0.0.0.0', ...this.egressEnv()] : []),
      ],
      ...(network ? {} : { ExposedPorts: { '7700/tcp': {}, '3000/tcp': {} } }),
      HostConfig: {
        ...(network
          ? { NetworkMode: network }
          : {
              PortBindings: {
                '7700/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
                '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
              },
            }),
        Memory: this.memoryBytes,
        NanoCpus: this.nanoCpus,
        SecurityOpt: ['no-new-privileges'],
        Binds: [`${workspaceVolumeName(sessionId)}:/workspace`],
      },
    })

    try {
      // Open egress: a second network with a route to the internet.
      if (network && this.egressMode === 'open' && this.egressDirectNetwork) {
        await this.docker.getNetwork(this.egressDirectNetwork).connect({ Container: container.id })
      }
      await container.start()
      // Named Docker volumes mount as root:root, overwriting the Dockerfile's
      // `chown sandbox:sandbox /workspace`. Fix ownership before the RPC agent
      // tries to write any files.
      await container.exec({ Cmd: ['chown', 'sandbox:sandbox', '/workspace'], User: 'root' })
        .then(exec => new Promise<void>((res, rej) => exec.start({}, (err: Error | null) => err ? rej(err) : res())))
      const info = await container.inspect()
      const addr = this.readAddress(sessionId, info)
      if (!addr) {
        throw new Error(network ? `container is not on network ${network}` : 'container did not expose RPC port')
      }

      const rpcClient = await this.waitForRpc(addr.rpc.host, addr.rpc.port, rpcToken)
      const ctx: SandboxContext = {
        type: 'sandbox-rpc',
        rpcClient,
        abortSignal: ac.signal,
        readFileStateCache: createReadFileStateCache(),
      }

      this.sessions.set(sessionId, { containerId: container.id, ...addr, ctx })

      // Register with hibernator for idle tracking
      if (this.hibernator) {
        this.hibernator.track(sessionId, container.id)
      }

      return ctx
    } catch (err) {
      try {
        await container.stop({ t: 1 }).catch(() => undefined)
        await container.remove({ force: true })
      } catch {
        // best effort
      }
      throw err
    }
  }

  /**
   * In-memory teardown: close the RPC client and remove the container. The
   * workspace volume is kept — it is the session's only copy of /workspace.
   */
  async endSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId)
    this.hibernator?.untrack(sessionId)
    this.preserved.delete(sessionId)
    if (!s) return
    s.ctx.rpcClient?.close()
    await this.killById(s.containerId)
    this.sessions.delete(sessionId)
  }

  /**
   * Full teardown for a deleted session — container, workspace volume and
   * any legacy snapshot — whether or not the session is loaded or asleep.
   * Pass the row's snapshot path if the row is already gone.
   */
  async destroySession(sessionId: string, legacySnapshotPath?: string | null): Promise<void> {
    await this.endSession(sessionId)
    // Not loaded (asleep, or untouched since a restart): find it by name.
    await this.killById(`sgent-${sessionId}`)
    try {
      await this.docker.getVolume(workspaceVolumeName(sessionId)).remove()
    } catch (err) {
      if (!/no such volume/i.test(err instanceof Error ? err.message : String(err))) {
        console.warn(`[orchestrator] could not remove the workspace volume of ${sessionId}:`, err instanceof Error ? err.message : err)
      }
    }
    const snapshots = new Set([join(this.snapshotDir, `${sessionId}.tgz`)])
    const fromRow = legacySnapshotPath ?? this.opts.sessionRepo?.get(sessionId)?.snapshotPath
    if (fromRow) snapshots.add(fromRow)
    for (const p of snapshots) {
      try { unlinkSync(p) } catch { /* none */ }
    }
  }

  poolStatus(): { warm: number; capacity: number } {
    return this.pool?.status() ?? { warm: 0, capacity: 0 }
  }

  getHostPort(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.hostPort
  }

  /**
   * How to reach a container, from its inspect info; null if it isn't
   * reachable in the current mode (no published RPC port, or not on the
   * sandbox network).
   */
  private readAddress(
    sessionId: string,
    info: Docker.ContainerInspectInfo,
  ): Omit<ContainerSession, 'containerId' | 'ctx'> | null {
    const networks = (info.NetworkSettings.Networks ?? {}) as Record<string, { IPAddress?: string }>
    if (this.sandboxNetwork) {
      const net = networks[this.sandboxNetwork]
      if (!net) return null
      return {
        hostPort: 0,
        rpc: { host: sandboxContainerName(sessionId), port: RPC_PORT },
        containerIp: net.IPAddress ?? '',
        previewHostPorts: {},
      }
    }
    const ports = info.NetworkSettings.Ports ?? {}
    const hostPort = parseInt(ports[`${RPC_PORT}/tcp`]?.[0]?.HostPort ?? '', 10)
    if (!hostPort) return null
    // Prefer the explicit network entry, fall back to the legacy top-level
    // field; empty means "use 127.0.0.1" (see getPreviewUpstream).
    const containerIp = Object.values(networks)[0]?.IPAddress || info.NetworkSettings.IPAddress || ''
    // Published preview ports: on macOS Docker Desktop the only way Caddy
    // (on the host) reaches a dev server, since bridge IPs aren't routable.
    const previewHostPorts: Record<number, number> = {}
    const port3000 = ports['3000/tcp']?.[0]?.HostPort
    if (port3000) previewHostPorts[3000] = parseInt(port3000, 10)
    return { hostPort, rpc: { host: '127.0.0.1', port: hostPort }, containerIp, previewHostPorts }
  }

  /**
   * Where Caddy should proxy a session's preview port, or undefined if the
   * session has no live container here.
   *   network mode   → `sgent-<id>:<port>`, any port
   *   published mode → `127.0.0.1:<published port>` (port 3000), else the
   *                    container's bridge IP (reachable on Linux only)
   * `hostHeader` is what the dev server sees: in network mode a loopback
   * address, because Vite and others reject unknown hostnames like
   * `sgent-<uuid>`.
   */
  getPreviewUpstream(sessionId: string, port: number): PreviewUpstream | undefined {
    const s = this.sessions.get(sessionId)
    if (!s) return undefined
    if (this.sandboxNetwork) {
      return { host: sandboxContainerName(sessionId), port, hostHeader: `127.0.0.1:${port}` }
    }
    const published = s.previewHostPorts[port]
    const up = published !== undefined
      ? { host: '127.0.0.1', port: published }
      : { host: s.containerIp || '127.0.0.1', port }
    return { ...up, hostHeader: `${up.host}:${up.port}` }
  }

  getRpcClient(sessionId: string): SandboxRpcClientImpl | null {
    const s = this.sessions.get(sessionId)
    const client = s?.ctx.rpcClient
    return client instanceof SandboxRpcClientImpl ? client : null
  }

  activeSessions(): string[] {
    return [...this.sessions.keys()]
  }

  async shutdown(): Promise<void> {
    this.hibernator?.stop()
    await this.pool?.stop()
  }

  private async killById(containerId: string): Promise<void> {
    try {
      const c = this.docker.getContainer(containerId)
      await c.stop({ t: 5 }).catch(() => undefined)
      await c.remove({ force: true })
    } catch {
      // best effort
    }
  }

  private async waitForRpc(host: string, port: number, token: string | undefined): Promise<SandboxRpcClientImpl> {
    let lastErr: unknown
    for (let i = 0; i < READY_MAX_ATTEMPTS; i++) {
      try {
        return await SandboxRpcClientImpl.connect(host, port, 1_000, token)
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS))
      }
    }
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
    throw new Error(`RPC agent at ${host}:${port} did not become ready: ${reason}`)
  }
}

