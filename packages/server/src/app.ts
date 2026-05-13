import { Hono } from 'hono'
import type { SandboxOrchestrator } from '@sgent/core'
import type { AuthDeps } from './auth.js'
import { authMiddleware, loginHandler, logoutHandler, meHandler } from './auth.js'
import { sessionsRoutes } from './routes/sessions.js'
import type { SessionManager } from './sessions/manager.js'
import type { SessionFanout } from './ws/fanout.js'

export interface AppDeps {
  auth: AuthDeps
  manager: SessionManager
  orchestrator: SandboxOrchestrator
  fanout: SessionFanout
  serverStartedAt: number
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

  // Auth endpoints (open paths handled by middleware allow-list).
  app.use('/api/*', authMiddleware(deps.auth))
  app.post('/api/login', loginHandler(deps.auth))
  app.post('/api/logout', logoutHandler(deps.auth))
  app.get('/api/me', meHandler(deps.auth))

  app.route('/api/sessions', sessionsRoutes(deps.manager, {
    orchestrator: deps.orchestrator,
    fanout: deps.fanout,
  }))

  return app
}
