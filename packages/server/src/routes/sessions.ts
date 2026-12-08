import { Hono } from 'hono'
import { z } from 'zod'
import type { SandboxOrchestrator } from '@sgent/core'
import type { SessionManager } from '../sessions/manager.js'
import type { SessionFanout } from '../ws/fanout.js'
import { addFileRoutes } from './files.js'

const permissionModeSchema = z.enum(['default', 'acceptEdits', 'plan', 'bypassPermissions'])

export interface SessionsRouteDeps {
  orchestrator: SandboxOrchestrator
  fanout: SessionFanout
}

export function sessionsRoutes(mgr: SessionManager, deps?: SessionsRouteDeps): Hono {
  const r = new Hono()

  r.get('/', async (c) => {
    return c.json(await mgr.list())
  })

  r.post('/', async (c) => {
    let body: { title?: unknown } = {}
    try {
      body = await c.req.json()
    } catch {
      // empty body is fine
    }
    const title = typeof body.title === 'string' ? body.title : undefined
    const s = await mgr.create(title)
    return c.json(s, 201)
  })

  r.get('/:id', async (c) => {
    const s = await mgr.get(c.req.param('id'))
    if (!s) return c.json({ error: 'not found' }, 404)
    return c.json(s)
  })

  r.delete('/:id', async (c) => {
    const ok = await mgr.delete(c.req.param('id'))
    if (!ok) return c.json({ error: 'not found' }, 404)
    return c.json({ ok: true })
  })

  r.post('/:id/messages', async (c) => {
    let body: { content?: unknown } = {}
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid json' }, 400)
    }
    const content = body.content
    if (typeof content !== 'string' || content.trim().length === 0) {
      return c.json({ error: 'content (string) required' }, 400)
    }
    const result = await mgr.sendMessage(c.req.param('id'), content)
    if (result.accepted) return c.json({ accepted: true }, 202)
    if (result.reason === 'not_found') return c.json({ error: 'not found' }, 404)
    return c.json({ error: 'turn in flight' }, 409)
  })

  // Clear chat: the conversation goes, the session's files and sandbox stay.
  r.post('/:id/clear', async (c) => {
    const res = await mgr.clearChat(c.req.param('id'))
    if (res === 'not_found') return c.json({ error: 'not found' }, 404)
    if (res === 'in_flight') return c.json({ error: 'turn in flight' }, 409)
    return c.json({ ok: true })
  })

  r.post('/:id/abort', async (c) => {
    const ok = mgr.abort(c.req.param('id'))
    if (!ok) return c.json({ error: 'no in-flight turn for this session' }, 404)
    return c.json({ ok: true }, 202)
  })

  r.patch('/:id', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'invalid json' }, 400)
    }
    const b = body as Record<string, unknown>
    const id = c.req.param('id')

    if (b?.permissionMode !== undefined) {
      const parsed = permissionModeSchema.safeParse(b.permissionMode)
      if (!parsed.success) {
        return c.json({ error: 'permissionMode must be one of: default, acceptEdits, plan, bypassPermissions' }, 400)
      }
      const ok = await mgr.setPermissionMode(id, parsed.data)
      if (!ok) return c.json({ error: 'not found' }, 404)
    }

    if (b?.title !== undefined) {
      if (typeof b.title !== 'string') {
        return c.json({ error: 'title must be a string' }, 400)
      }
      const ok = await mgr.renameSession(id, b.title)
      if (!ok) return c.json({ error: 'not found' }, 404)
    }

    return c.json({ ok: true })
  })

  if (deps) {
    addFileRoutes(r, deps.orchestrator, mgr, deps.fanout)
  }

  return r
}
