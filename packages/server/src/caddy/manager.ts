import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  baseConfig,
  CADDY_ADMIN,
  CADDY_HTTP_PORT,
  CADDY_SERVER_NAME,
  FALLBACK_ROUTE_ID,
  previewRoute,
  routeId,
} from './templates.js'

const ADMIN_URL = CADDY_ADMIN.url
const READY_TIMEOUT_MS = 10_000
const READY_POLL_INTERVAL_MS = 250
/** External Caddy: how often to check it still has sgent's config. */
const WATCH_INTERVAL_MS = 10_000

// Caddy 2.11+ enforces an Origin header on admin requests. Node's fetch
// doesn't set one by default; without this, every admin call 403s with
// "client is not allowed to access from origin ''". Caddy checks it against
// the admin listen address (127.0.0.1:2019 in dev, the sidecar's own bind
// address such as 0.0.0.0:2019 in Compose — not the name we dial).
const ADMIN_HEADERS = { Origin: CADDY_ADMIN.origin } as const

/**
 * Stop Caddy instances an earlier backend spawned but never shut down (killed
 * with SIGKILL, crashed). Caddy listens with SO_REUSEPORT, so a leftover
 * instance silently shares :8080 and :2019 with a fresh one and takes a random
 * share of requests — answering preview requests without the new routes.
 * Only instances carrying sgent's server config are stopped; any other Caddy
 * on the admin port belongs to someone else and is left alone.
 */
export async function stopOrphanedCaddy(): Promise<number> {
  let stopped = 0
  for (let i = 0; i < 20; i++) {
    let config: string
    try {
      const res = await fetch(`${ADMIN_URL}/config/apps/http/servers/${CADDY_SERVER_NAME}`, {
        headers: ADMIN_HEADERS,
        signal: AbortSignal.timeout(1000),
      })
      config = res.ok ? (await res.text()).trim() : 'null'
    } catch {
      return stopped // nothing listening on the admin port
    }
    if (config === 'null') {
      console.warn(`[caddy] another Caddy (not sgent's) is using ${ADMIN_URL}; previews may not work`)
      return stopped
    }
    await fetch(`${ADMIN_URL}/stop`, {
      method: 'POST',
      headers: ADMIN_HEADERS,
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined)
    stopped++
    await sleep(200)
  }
  return stopped
}

export interface CaddyManagerOptions {
  // Caddy binary on PATH. Override with SGENT_CADDY_BIN if installed elsewhere.
  binary?: string
  // Adopt an already-running Caddy instead of spawning one. Useful in Docker
  // Compose where a sidecar Caddy is started by docker-compose.
  externalCaddy?: boolean
  // Where Caddy writes its logs. Stdout is piped here so the dev workflow
  // (make logs) can tail it alongside the server.
  logStream?: NodeJS.WritableStream
}

export type CaddyStatus =
  | { kind: 'down'; reason: 'binary_missing' | 'spawn_failed' | 'admin_unreachable'; detail?: string }
  | { kind: 'starting' }
  | { kind: 'ready' }

export interface PreviewRouteRequest {
  sessionId: string
  port: number
  upstreamHost: string
  // Optional override of the port Caddy dials. When using Docker-published
  // host ports, this differs from `port` (the in-container dev-server port).
  upstreamPort?: number
  // Host header sent upstream; defaults to `<upstreamHost>:<dial port>`.
  hostHeader?: string
}

/**
 * Manages a single Caddy instance and its preview-route table. Designed to
 * fail soft: if Caddy isn't installed or the admin API is unreachable, the
 * manager logs a warning and turns into a no-op — the rest of the server keeps
 * running and the UI surfaces "preview unavailable" instead of crashing.
 */
export class CaddyManager {
  private child: ChildProcess | null = null
  private status: CaddyStatus = { kind: 'down', reason: 'admin_unreachable' }
  private bootPromise: Promise<CaddyStatus> | null = null
  /** Client ranges refused by the app route (the sandbox network's subnets). */
  private appDenyRanges: string[] = []
  /** Preview routes we want in Caddy, re-applied if it loses its config. */
  private wanted = new Map<string, PreviewRouteRequest>()
  private watchTimer: NodeJS.Timeout | null = null
  private healing: Promise<void> | null = null
  private warnedRefused = false

  constructor(private readonly opts: CaddyManagerOptions = {}) {}

  getStatus(): CaddyStatus {
    return this.status
  }

  /** Set before boot(): clients in these ranges never reach the app route. */
  setAppDenyRanges(ranges: string[]): void {
    this.appDenyRanges = ranges
  }

  /**
   * Start Caddy (or adopt an existing instance) and post the base config to
   * the admin API. Idempotent — safe to call multiple times.
   */
  async boot(): Promise<CaddyStatus> {
    if (this.bootPromise) return this.bootPromise
    this.bootPromise = this.bootInternal()
    return this.bootPromise
  }

  private async bootInternal(): Promise<CaddyStatus> {
    // Adopt an externally-managed Caddy (sidecar). Just probe readiness.
    if (this.opts.externalCaddy) {
      const ready = await this.waitForAdmin()
      this.status = ready
        ? { kind: 'ready' }
        : { kind: 'down', reason: 'admin_unreachable', detail: `external Caddy not reachable at ${ADMIN_URL}` }
      if (this.status.kind === 'ready') {
        await this.postBaseConfig()
        console.log(`[caddy] configured  admin=${ADMIN_URL}  http=:${CADDY_HTTP_PORT}`)
      } else {
        console.warn(`[caddy] ${this.status.detail}; previews (and, in Compose, the app) are unavailable until it answers — retrying every ${WATCH_INTERVAL_MS / 1000} s`)
      }
      // A sidecar restarts on its own schedule and comes back empty: keep
      // checking it still carries our config, and restore it if not.
      this.watchTimer = setInterval(() => { void this.heal() }, WATCH_INTERVAL_MS)
      this.watchTimer.unref?.()
      return this.status
    }

    const binary = this.opts.binary ?? process.env['SGENT_CADDY_BIN'] ?? 'caddy'
    this.status = { kind: 'starting' }
    const orphans = await stopOrphanedCaddy()
    if (orphans > 0) console.log(`[caddy] stopped ${orphans} leftover instance(s) from an earlier run`)
    let child: ChildProcess
    try {
      // JSON is Caddy's native config format — no --adapter needed (and passing
      // --adapter json errors with "unrecognized config adapter").
      child = spawn(binary, ['run', '--config', '-'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.status = { kind: 'down', reason: 'spawn_failed', detail }
      console.warn(`[caddy] spawn failed: ${detail}`)
      return this.status
    }

    // Handle the common "binary not on PATH" case explicitly. Node emits an
    // 'error' event on the child process when the exec fails (ENOENT).
    let spawnError: Error | null = null
    child.once('error', (err) => {
      spawnError = err
      this.status = { kind: 'down', reason: 'binary_missing', detail: err.message }
      console.warn(`[caddy] binary not available (${err.message}). Preview URLs are disabled. Install with: brew install caddy`)
    })

    child.once('exit', (code, sig) => {
      // Only downgrade status if we believed we were running.
      if (this.status.kind !== 'down') {
        this.status = { kind: 'down', reason: 'spawn_failed', detail: `caddy exited code=${code} sig=${sig}` }
        console.warn(`[caddy] process exited (code=${code} sig=${sig}). Preview URLs are disabled.`)
      }
    })

    if (child.stdout && this.opts.logStream) child.stdout.pipe(this.opts.logStream, { end: false })
    if (child.stderr && this.opts.logStream) child.stderr.pipe(this.opts.logStream, { end: false })

    // Pipe the base config in via stdin so we don't need a Caddyfile on disk.
    if (child.stdin) {
      child.stdin.end(JSON.stringify(baseConfig(process.env, this.appDenyRanges)))
    }

    this.child = child

    // Caddy boot is fast (~50-200ms) but the admin endpoint can take a beat to
    // bind. Poll until it answers or we time out.
    const ready = await this.waitForAdmin()
    if (spawnError) return this.status
    if (!ready) {
      this.status = { kind: 'down', reason: 'admin_unreachable', detail: 'admin API never responded' }
      console.warn('[caddy] admin API never came up')
      return this.status
    }
    this.status = { kind: 'ready' }
    console.log(`[caddy] ready  admin=${ADMIN_URL}  http=:${CADDY_HTTP_PORT}`)
    return this.status
  }

  private async waitForAdmin(): Promise<boolean> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${ADMIN_URL}/config/`, {
          headers: ADMIN_HEADERS,
          signal: AbortSignal.timeout(500),
        })
        if (res.ok) return true
        if (res.status === 403 && !this.warnedRefused) {
          this.warnedRefused = true
          console.warn(`[caddy] admin API at ${ADMIN_URL} refused us (${(await res.text()).trim().slice(0, 200)}): the Origin we send is ${ADMIN_HEADERS.Origin}, which must match Caddy's admin listen address (CADDY_ADMIN / CADDY_ADMIN_LISTEN)`)
        }
      } catch {
        // ignore — Caddy not up yet
      }
      await sleep(READY_POLL_INTERVAL_MS)
    }
    return false
  }

  private async postBaseConfig(): Promise<void> {
    // For an externally-managed Caddy we PUT the whole base config so the
    // server name + listener are guaranteed to exist. Sidecar startup might
    // not include them.
    try {
      const res = await fetch(`${ADMIN_URL}/load`, {
        method: 'POST',
        headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify(baseConfig(process.env, this.appDenyRanges)),
      })
      if (!res.ok) {
        console.warn(`[caddy] base config POST failed: ${res.status} ${await res.text()}`)
      }
    } catch (err) {
      console.warn(`[caddy] base config POST threw: ${err instanceof Error ? err.message : err}`)
    }
  }

  // ── Route table ────────────────────────────────────────────────────────────

  /**
   * Add or replace a preview route for (sessionId, port). Idempotent: calling
   * twice with the same args is a no-op on the second call (Caddy will refuse
   * a duplicate @id; we DELETE first to be safe).
   */
  async addRoute(req: PreviewRouteRequest): Promise<boolean> {
    const id = routeId(req.sessionId, req.port)
    // Remembered even while Caddy is down: applied once it's back.
    this.wanted.set(id, req)
    if (this.status.kind !== 'ready') return false
    return this.putRoute(id, req)
  }

  private async putRoute(id: string, req: PreviewRouteRequest): Promise<boolean> {
    // DELETE first so re-registration after a container IP change works.
    await this.deleteById(id, { silent: true })
    try {
      // Caddy 2.11's `POST /routes/...` rejects single-route bodies with
      // "final element is not an array". `PUT /routes/0` reliably inserts
      // at index 0 across versions.
      const res = await fetch(
        `${ADMIN_URL}/config/apps/http/servers/${CADDY_SERVER_NAME}/routes/0`,
        {
          method: 'PUT',
          headers: { ...ADMIN_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify(previewRoute(req)),
        },
      )
      if (!res.ok) {
        console.warn(`[caddy] addRoute ${id} failed: ${res.status} ${await res.text()}`)
        return false
      }
      return true
    } catch (err) {
      console.warn(`[caddy] addRoute ${id} threw: ${err instanceof Error ? err.message : err}`)
      return false
    }
  }

  /**
   * Remove the route for (sessionId, port). Idempotent — succeeds whether or
   * not the route exists.
   */
  async removeRoute(sessionId: string, port: number): Promise<boolean> {
    this.wanted.delete(routeId(sessionId, port))
    if (this.status.kind !== 'ready') return false
    return this.deleteById(routeId(sessionId, port), {})
  }

  /**
   * Remove every preview route for a session, regardless of port. Used on
   * session delete and on hibernation. We have to enumerate because admin
   * API doesn't support wildcard deletion.
   */
  async removeSession(sessionId: string): Promise<number> {
    for (const [id, r] of this.wanted) if (r.sessionId === sessionId) this.wanted.delete(id)
    if (this.status.kind !== 'ready') return 0
    try {
      const res = await fetch(
        `${ADMIN_URL}/config/apps/http/servers/${CADDY_SERVER_NAME}/routes`,
        { headers: ADMIN_HEADERS },
      )
      if (!res.ok) return 0
      const routes = (await res.json()) as Array<{ '@id'?: string }>
      const prefix = `sgent_preview__${sessionId}__`
      let removed = 0
      for (const r of routes) {
        if (r['@id'] && r['@id'].startsWith(prefix)) {
          if (await this.deleteById(r['@id'], { silent: true })) removed++
        }
      }
      return removed
    } catch (err) {
      console.warn(`[caddy] removeSession ${sessionId} threw: ${err instanceof Error ? err.message : err}`)
      return 0
    }
  }

  private async deleteById(id: string, opts: { silent?: boolean }): Promise<boolean> {
    try {
      const res = await fetch(`${ADMIN_URL}/id/${id}`, {
        method: 'DELETE',
        headers: ADMIN_HEADERS,
      })
      // 200 = deleted; 404/500 = wasn't there. Both are fine — we treat
      // this as idempotent.
      if (!res.ok && !opts.silent && res.status !== 404) {
        console.warn(`[caddy] DELETE ${id} returned ${res.status}`)
      }
      return res.ok
    } catch (err) {
      if (!opts.silent) {
        console.warn(`[caddy] DELETE ${id} threw: ${err instanceof Error ? err.message : err}`)
      }
      return false
    }
  }

  /**
   * External Caddy only: if it lost our config (restarted) or only now
   * answers, load the base config and every wanted route again.
   */
  async heal(): Promise<void> {
    if (this.healing) return this.healing
    this.healing = (async () => {
      let present: boolean
      try {
        const res = await fetch(`${ADMIN_URL}/id/${FALLBACK_ROUTE_ID}`, { headers: ADMIN_HEADERS, signal: AbortSignal.timeout(2000) })
        if (res.status === 403 && !this.warnedRefused) {
          this.warnedRefused = true
          console.warn(`[caddy] admin API refused us: the Origin we send is ${ADMIN_HEADERS.Origin}, which must match Caddy's admin listen address`)
        }
        if (!res.ok && res.status !== 404) return // unreachable or refusing: try again later
        present = res.ok
      } catch {
        if (this.status.kind === 'ready') {
          this.status = { kind: 'down', reason: 'admin_unreachable', detail: `external Caddy not reachable at ${ADMIN_URL}` }
        }
        return
      }
      if (present && this.status.kind === 'ready') return
      console.log(`[caddy] ${present ? 'reachable again' : 'has no sgent config (restarted?)'}; restoring it and ${this.wanted.size} preview route(s)`)
      this.status = { kind: 'ready' }
      await this.postBaseConfig()
      for (const [id, req] of this.wanted) await this.putRoute(id, req)
    })().finally(() => { this.healing = null })
    return this.healing
  }

  /** Prometheus text from the admin API (preview request counters), or null. */
  async metrics(): Promise<string | null> {
    if (this.status.kind !== 'ready') return null
    try {
      const res = await fetch(`${ADMIN_URL}/metrics`, { headers: ADMIN_HEADERS, signal: AbortSignal.timeout(2000) })
      return res.ok ? await res.text() : null
    } catch {
      return null
    }
  }

  async shutdown(): Promise<void> {
    if (this.watchTimer) clearInterval(this.watchTimer)
    this.watchTimer = null
    if (this.child && !this.child.killed) {
      this.child.kill('SIGTERM')
      // Wait briefly for clean exit; force-kill if it doesn't go.
      const exited = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), 2000)
        this.child!.once('exit', () => {
          clearTimeout(t)
          resolve(true)
        })
      })
      if (!exited) this.child.kill('SIGKILL')
    }
    this.child = null
    this.status = { kind: 'down', reason: 'admin_unreachable' }
    this.bootPromise = null
  }
}
