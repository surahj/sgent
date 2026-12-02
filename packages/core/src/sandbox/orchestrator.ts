import Docker from 'dockerode'
import type { SandboxContext } from '../types.js'
import type { SessionRepo } from '../db/repo.js'
import { createReadFileStateCache } from '../tools/sandbox/read-file-state.js'
import { SandboxRpcClientImpl } from './rpc-client.js'
import { ContainerPool, resolveInstanceId } from './pool.js'
import { Hibernator } from './hibernation.js'

const DEFAULT_IMAGE = process.env['SGENT_SANDBOX_IMAGE'] ?? 'sgent-sandbox:local'
const READY_POLL_INTERVAL_MS = 250
const READY_MAX_ATTEMPTS = 40 // 10s total

// Env vars forwarded from the host into every sandbox container. This lets
// the deploy tool (wrangler) authenticate without baking credentials into the
// image, and lets any agent-spawned process reach external APIs.
const ENV_PASSTHROUGH = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
] as const

export interface OrchestratorOptions {
  image?: string
  memoryBytes?: number
  cpus?: number
  poolSize?: number
  idleMs?: number
  snapshotDir?: string
  maxSnapshotBytes?: number
  dataDir?: string
  /** When provided, enables hibernation. Required for idle-based hibernation. */
  sessionRepo?: SessionRepo
}

interface ContainerSession {
  containerId: string
  hostPort: number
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

  constructor(private readonly opts: OrchestratorOptions = {}) {
    this.image = opts.image ?? DEFAULT_IMAGE
    this.memoryBytes = opts.memoryBytes ?? 2 * 1024 * 1024 * 1024
    this.nanoCpus = (opts.cpus ?? 2) * 1_000_000_000
  }

  /**
   * One-time boot: sweep stale containers, start pool, start hibernator.
   * Called once by the server entrypoint or tests.
   */
  async boot(dataDir = 'data'): Promise<void> {
    const poolSize = this.opts.poolSize ?? parseInt(process.env['SGENT_POOL_SIZE'] ?? '2', 10)
    const idleMs = this.opts.idleMs ?? parseInt(process.env['SGENT_HIBERNATE_IDLE_MS'] ?? '600000', 10)
    const snapshotDir = this.opts.snapshotDir ?? (process.env['SGENT_SNAPSHOT_DIR'] ?? `${dataDir}/snapshots`)
    const maxSnapshotBytes = this.opts.maxSnapshotBytes ?? parseInt(process.env['SGENT_SNAPSHOT_MAX_BYTES'] ?? String(512 * 1024 * 1024), 10)

    const instanceId = resolveInstanceId(dataDir)

    if (poolSize > 0) {
      this.pool = new ContainerPool({
        size: poolSize,
        image: this.image,
        instanceId,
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
        maxSnapshotBytes,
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
   *   2. Session is hibernated in DB → restore from snapshot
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
    // code. Move its workspace to a current one (snapshot → restore); its
    // dev servers are restarted by the restore listeners.
    await this.migrateIfStale(sessionId)

    // Check DB status for hibernated sessions
    const dbRow = this.opts.sessionRepo?.get(sessionId)
    if (dbRow?.status === 'hibernated' && this.hibernator) {
      // Restore: start a fresh container then pipe snapshot in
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
   * the current sandbox image, hibernate it so the next restore uses the
   * current one. Best effort: a workspace over the snapshot cap stays put.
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
    if (info.Image === currentImageId) return
    console.log(`[orchestrator] session ${sessionId} runs an outdated sandbox image; migrating its workspace`)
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
      const container = this.docker.getContainer(`sgent-${sessionId}`)
      const info = await container.inspect()
      if (info.State.Status !== 'running') return null

      const portInfo = info.NetworkSettings.Ports['7700/tcp']
      const portStr = portInfo?.[0]?.HostPort
      const hostPort = portStr ? parseInt(portStr, 10) : NaN
      if (!hostPort || Number.isNaN(hostPort)) return null

      const networks = info.NetworkSettings.Networks ?? {}
      const firstNet = Object.values(networks)[0] as { IPAddress?: string } | undefined
      const containerIp = firstNet?.IPAddress || info.NetworkSettings.IPAddress || ''

      const previewHostPorts: Record<number, number> = {}
      const port3000 = info.NetworkSettings.Ports['3000/tcp']?.[0]?.HostPort
      if (port3000) previewHostPorts[3000] = parseInt(port3000, 10)

      const rpcClient = await this.waitForRpc('127.0.0.1', hostPort)
      const ac = new AbortController()
      const ctx: SandboxContext = {
        type: 'sandbox-rpc',
        rpcClient,
        abortSignal: ac.signal,
        readFileStateCache: createReadFileStateCache(),
      }

      this.sessions.set(sessionId, { containerId: container.id, hostPort, containerIp, previewHostPorts, ctx })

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

    const container = await this.docker.createContainer({
      Image: this.image,
      name: `sgent-${sessionId}`,
      Labels: {
        'sgent.managed': 'true',
        'sgent.session': sessionId,
        'sgent.created': new Date().toISOString(),
      },
      Env: sandboxEnv,
      ExposedPorts: { '7700/tcp': {}, '3000/tcp': {} },
      HostConfig: {
        PortBindings: {
          '7700/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
          '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
        },
        Memory: this.memoryBytes,
        NanoCpus: this.nanoCpus,
        SecurityOpt: ['no-new-privileges'],
        Binds: [`sgent-ws-${sessionId}:/workspace`],
      },
    })

    try {
      await container.start()
      // Named Docker volumes mount as root:root, overwriting the Dockerfile's
      // `chown sandbox:sandbox /workspace`. Fix ownership before the RPC agent
      // tries to write any files.
      await container.exec({ Cmd: ['chown', 'sandbox:sandbox', '/workspace'], User: 'root' })
        .then(exec => new Promise<void>((res, rej) => exec.start({}, (err: Error | null) => err ? rej(err) : res())))
      const info = await container.inspect()
      const portInfo = info.NetworkSettings.Ports['7700/tcp']
      const portStr = portInfo?.[0]?.HostPort
      const hostPort = portStr ? parseInt(portStr, 10) : NaN
      if (!hostPort || Number.isNaN(hostPort)) {
        throw new Error('container did not expose RPC port')
      }
      // Container IP: prefer the explicit network entry, fall back to the
      // legacy top-level field. Empty string is treated as "use host:hostPort"
      // by callers so dev mode without a configured network still works.
      const networks = info.NetworkSettings.Networks ?? {}
      const firstNet = Object.values(networks)[0] as { IPAddress?: string } | undefined
      const containerIp = firstNet?.IPAddress || info.NetworkSettings.IPAddress || ''

      // Pull the published host ports for any preview ports we exposed.
      // On macOS this is the only way Caddy (running on the host) can reach
      // the dev server.
      const previewHostPorts: Record<number, number> = {}
      const port3000 = info.NetworkSettings.Ports['3000/tcp']?.[0]?.HostPort
      if (port3000) previewHostPorts[3000] = parseInt(port3000, 10)

      const rpcClient = await this.waitForRpc('127.0.0.1', hostPort)
      const ctx: SandboxContext = {
        type: 'sandbox-rpc',
        rpcClient,
        abortSignal: ac.signal,
        readFileStateCache: createReadFileStateCache(),
      }

      this.sessions.set(sessionId, { containerId: container.id, hostPort, containerIp, previewHostPorts, ctx })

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

  async endSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId)
    this.hibernator?.untrack(sessionId)
    if (!s) return
    s.ctx.rpcClient?.close()
    await this.killById(s.containerId)
    // Remove the named workspace volume
    try {
      await this.docker.getVolume(`sgent-ws-${sessionId}`).remove()
    } catch {
      // best effort
    }
    this.sessions.delete(sessionId)
  }

  /** Full teardown for a deleted session — container + volume + snapshot. */
  async destroySession(sessionId: string): Promise<void> {
    await this.endSession(sessionId)
    // Remove snapshot if one exists
    if (this.opts.sessionRepo) {
      const row = this.opts.sessionRepo.get(sessionId)
      if (row?.snapshotPath) {
        try {
          const { unlinkSync } = await import('node:fs')
          unlinkSync(row.snapshotPath)
        } catch {
          // best effort
        }
      }
    }
  }

  poolStatus(): { warm: number; capacity: number } {
    return this.pool?.status() ?? { warm: 0, capacity: 0 }
  }

  getHostPort(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.hostPort
  }

  /**
   * Container IP for Caddy preview routing. Empty string means the container
   * isn't on a Docker network we can reach by IP (e.g. host network mode in
   * some dev configs) — callers should fall back to `127.0.0.1` and let the
   * sandbox's published port handle the connection.
   */
  getContainerIp(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.containerIp
  }

  /**
   * Host port that Docker bound the given container preview port to. Used
   * by Caddy on macOS where bridge-network container IPs aren't routable
   * from the host — proxying to `127.0.0.1:<host_port>` works on both
   * macOS Docker Desktop and Linux Docker, so callers should prefer this
   * over getContainerIp + container port.
   */
  getPreviewHostPort(sessionId: string, containerPort: number): number | undefined {
    return this.sessions.get(sessionId)?.previewHostPorts[containerPort]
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

  private async waitForRpc(host: string, port: number): Promise<SandboxRpcClientImpl> {
    let lastErr: unknown
    for (let i = 0; i < READY_MAX_ATTEMPTS; i++) {
      try {
        return await SandboxRpcClientImpl.connect(host, port, 1_000)
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS))
      }
    }
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
    throw new Error(`RPC agent at ${host}:${port} did not become ready: ${reason}`)
  }
}

