import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type MiddlewareHandler } from 'hono'
import type { SandboxOrchestrator } from '@sgent/core'
import type { AuthDeps } from './auth.js'
import { authMiddleware, loginHandler, logoutHandler, meHandler, originMiddleware } from './auth.js'
import { sessionsRoutes } from './routes/sessions.js'
import type { SessionManager } from './sessions/manager.js'
import type { SessionFanout } from './ws/fanout.js'

export interface AppDeps {
  auth: AuthDeps
  manager: SessionManager
  orchestrator: SandboxOrchestrator
  fanout: SessionFanout
  serverStartedAt: number
  // Built web app (packages/web/dist) to serve at `/`. Set by SGENT_WEB_DIST
  // in the server image; unset in `make dev`, where Vite serves the UI.
  webDist?: string | undefined
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()

  // Health is always public — used by Docker / load balancers and the
  // SPA's "server back online" toast on reconnect.
  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      version: '0.3.0-dev',
      uptimeMs: Date.now() - deps.serverStartedAt,
      authMode: deps.auth.mode.kind,
    }),
  )

  // Only Sgent's own pages may call the API (not previews or other sites).
  app.use('/api/*', originMiddleware(deps.auth))
  // Auth endpoints (open paths handled by middleware allow-list).
  app.use('/api/*', authMiddleware(deps.auth))
  app.post('/api/login', loginHandler(deps.auth))
  app.post('/api/logout', logoutHandler(deps.auth))
  app.get('/api/me', meHandler(deps.auth))

  app.route('/api/sessions', sessionsRoutes(deps.manager, {
    orchestrator: deps.orchestrator,
    fanout: deps.fanout,
  }))

  if (deps.webDist) app.use('*', webApp(deps.webDist))

  return app
}

const isBackendPath = (p: string): boolean => p === '/api' || p.startsWith('/api/') || p === '/ws' || p.startsWith('/ws/')

/**
 * The web app's files, with SPA fallback: a path without a file extension
 * (`/sessions/<id>`) gets index.html so the client router can take it. /api
 * and /ws are never answered from here. Vite's hashed `/assets/*` are cached
 * for good; index.html is revalidated so a new image takes effect on reload.
 */
function webApp(root: string): MiddlewareHandler {
  const files = serveStatic({ root })
  let index: string | null = null
  return async (c, next) => {
    const path = c.req.path
    if (isBackendPath(path) || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) return next()
    const res = await files(c, async () => {})
    if (res) {
      res.headers.set('Cache-Control', path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
      return res
    }
    const last = path.slice(path.lastIndexOf('/') + 1)
    if (last.includes('.')) return next() // a missing file stays a 404
    index ??= readFileSync(join(root, 'index.html'), 'utf8')
    c.header('Cache-Control', 'no-cache')
    return c.html(index)
  }
}
