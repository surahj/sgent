import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { getRequestListener } from '@hono/node-server'
import {
  createProvider,
  createSandboxRegistry,
  resolveContextWindow,
  openSgentDb,
  publicUrlFromEnv,
  SandboxImageError,
  SandboxNetworkError,
  SandboxOrchestrator,
} from '@sgent/core'
import { createApp } from './app.js'
import { AuthConfigError, cookieSecure, resolveAuth } from './auth.js'
import { watchPreviewActivity } from './caddy/activity.js'
import { CaddyManager } from './caddy/manager.js'
import { SessionManager } from './sessions/manager.js'
import { SessionFanout } from './ws/fanout.js'
import { attachWsServer } from './ws/server.js'

let stopCaddy: (() => Promise<void>) | null = null

export async function start(): Promise<{ close: () => Promise<void>; port: number }> {
  const port = parseInt(process.env['PORT'] ?? '8787', 10)
  const host = process.env['HOST'] ?? '127.0.0.1'
  const dataDir = process.env['SGENT_DATA_DIR'] ?? 'data'
  await mkdir(dataDir, { recursive: true })

  const serverStartedAt = Date.now()

  let auth: Awaited<ReturnType<typeof resolveAuth>>
  try {
    auth = await resolveAuth(process.env, dataDir)
  } catch (err) {
    if (err instanceof AuthConfigError) {
      console.error(`[startup] ${err.message}`)
      process.exit(1)
    }
    throw err
  }
  const isSecure = cookieSecure(process.env)
  const publicUrl = publicUrlFromEnv(process.env)
  const authDeps = { mode: auth, isSecure, publicOrigin: publicUrl?.origin }
  if (publicUrl && /^[\d.]+$|:/.test(publicUrl.hostname) && !process.env['SGENT_PREVIEW_BASE_URL']) {
    console.warn(`[startup] SGENT_PUBLIC_URL uses an IP address; previews need a host name (<session>-<port>.preview.<host>). Set SGENT_PREVIEW_BASE_URL to a wildcard DNS name.`)
  }

  const provider = createProvider()
  const contextWindow = await resolveContextWindow(provider, provider.defaultModel)
  if (contextWindow.warning) console.warn(`[startup] ${contextWindow.warning}`)
  console.log(
    `[startup] model ${provider.name ?? 'llm'}/${provider.defaultModel}, ` +
      `context window ${contextWindow.tokens} (${contextWindow.source})`,
  )
  const registry = createSandboxRegistry()

  const dbPath = process.env['SGENT_DB'] ?? `${dataDir}/sgent.db`
  const opened = openSgentDb(dbPath)

  const orchestrator = new SandboxOrchestrator({ sessionRepo: opened.sessions, dataDir })

  if (opened.migration.from !== opened.migration.to) {
    console.log(`[db] migrated schema ${opened.migration.from} → ${opened.migration.to}`)
  }

  const fanout = new SessionFanout()
  const caddy = new CaddyManager({
    externalCaddy: process.env['SGENT_CADDY_EXTERNAL'] === '1',
    // Pipe Caddy's stdout/stderr to our own stderr so diagnostics (config
    // errors, route-add failures) show up in logs/server.log next to the
    // rest of the server output.
    logStream: process.stderr,
  })
  stopCaddy = () => caddy.shutdown()
  const manager = new SessionManager({
    fanout,
    orchestrator,
    provider,
    contextWindow: contextWindow.tokens,
    registry,
    persistence: {
      db: opened.db,
      projects: opened.projects,
      sessions: opened.sessions,
      messages: opened.messages,
      rules: opened.rules,
    },
    serverStartedAt,
    caddy,
  })
  manager.boot()

  const app = createApp({
    auth: authDeps,
    manager,
    orchestrator,
    fanout,
    serverStartedAt,
    webDist: process.env['SGENT_WEB_DIST'] || undefined,
  })

  // Build a node http.Server with Hono's request listener so we can attach
  // our own WS upgrade handler to the same socket.
  const httpServer = createServer(getRequestListener(app.fetch))
  attachWsServer(httpServer, {
    fanout,
    manager,
    orchestrator,
    auth: authDeps,
    serverStartedAt,
  })

  // Bind the listener BEFORE warming the sandbox pool. Pool warm-up can take
  // 30s+ on a cold Docker; binding first means /api/health and /api/login are
  // responsive immediately and the SPA stops racing the boot. Requests that
  // actually need a sandbox (session create/run) await pool readiness inside
  // the orchestrator.
  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => resolve())
  })

  console.log(`sgent server listening on http://${host}:${port}  auth=${auth.kind}`)
  if (publicUrl) console.log(`[startup] open ${publicUrl.origin}`)

  // Sweep leaked containers and warm the pool in the background.
  const sandboxReady = (async () => {
    try {
      await orchestrator.checkSandboxNetwork()
    } catch (err) {
      // A misconfigured network makes every session fail: stop with the
      // reason instead of serving a broken app. (Docker being down is not
      // fatal here; it is reported below and sessions retry.)
      if (err instanceof SandboxNetworkError) {
        console.error(`[startup] ${err.message}`)
        process.exit(1)
      }
    }
    if (orchestrator.sandboxNetwork) console.log(`[sandbox] network mode: sandboxes join ${orchestrator.sandboxNetwork}`)
    try {
      // Preserve containers for sessions still in the DB so dev servers
      // survive backend restarts (tsx --watch). Only orphaned containers
      // (no matching session row) are removed.
      const activeSessionIds = new Set(opened.sessions.list().map((s) => s.id))
      const swept = await orchestrator.cleanupStale(activeSessionIds)
      if (swept > 0) console.log(`(swept ${swept} stale container${swept > 1 ? 's' : ''})`)
    } catch (err) {
      console.warn('[startup] cleanupStale skipped (Docker may be down):', err instanceof Error ? err.message : err)
    }
    try {
      await orchestrator.boot(dataDir)
      const ps = orchestrator.poolStatus()
      if (ps.capacity > 0) console.log(`[pool] warming ${ps.capacity} container(s)`)
    } catch (err) {
      // No sandbox image means no session can run: stop with the reason.
      if (err instanceof SandboxImageError) {
        console.error(`[startup] ${err.message}`)
        process.exit(1)
      }
      console.warn('[startup] pool/hibernator boot skipped:', err instanceof Error ? err.message : err)
    }
  })()

  // Caddy boot is best-effort: if the binary isn't installed or the admin
  // API never comes up, preview routes silently no-op. Don't block the
  // HTTP listener or the pool warm-up on it.
  // Compose: requests from the sandbox network never reach the app through Caddy.
  if (orchestrator.sandboxNetwork) {
    try {
      const subnets = await orchestrator.sandboxSubnets()
      caddy.setAppDenyRanges(subnets)
      console.log(`[caddy] app route refuses the sandbox network (${subnets.join(', ') || 'no subnet found'})`)
    } catch (err) {
      console.warn('[caddy] could not read the sandbox network subnets:', err instanceof Error ? err.message : err)
    }
  }
  const caddyReady = caddy.boot()

  // Previews whose containers survived this restart need their routes and UI
  // state back; that needs both the hibernator (tracking) and Caddy (routes).
  // Preview traffic bypasses the backend; count it as activity so a session
  // someone is using through its preview isn't hibernated.
  const previewActivity = watchPreviewActivity({
    fetchMetrics: () => caddy.metrics(),
    onActive: (sessionId) => orchestrator.trackActivity(sessionId),
  })

  void Promise.all([sandboxReady, caddyReady])
    .then(() => manager.restorePreviews())
    .catch((err) => console.warn('[startup] preview restore failed:', err instanceof Error ? err.message : err))

  return {
    port,
    close: async () => {
      previewActivity.stop()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      await manager.shutdown()
      await orchestrator.shutdown()
      await caddy.shutdown()
    },
  }
}

// Entry point: this file is the dev/start target. Tests import the building
// blocks (createApp, SessionManager, etc.) from their own modules, not from
// here, so unconditional boot is safe.
start().catch((err) => {
  console.error('[fatal]', err)
  process.exit(1)
})

let shuttingDown = false
const shutdown = (): void => {
  if (shuttingDown) return
  shuttingDown = true
  console.log('\nshutting down...')
  // Caddy is a child process and outlives us unless stopped explicitly (every
  // `--watch` restart used to leak one). Only Caddy: session containers are
  // meant to survive restarts.
  void Promise.race([stopCaddy?.(), sleep(3000)]).finally(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
