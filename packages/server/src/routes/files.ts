import { createHash } from 'node:crypto'
import type { Hono } from 'hono'
import type { SandboxOrchestrator } from '@sgent/core'
import type { SessionManager } from '../sessions/manager.js'
import type { SessionFanout } from '../ws/fanout.js'

const MAX_FILE_BYTES = 5 * 1024 * 1024
const WORKSPACE = '/workspace'

function validatePath(raw: string): string | null {
  if (!raw) return null
  const p = raw.startsWith('/') ? raw : `${WORKSPACE}/${raw}`
  if (p !== WORKSPACE && !p.startsWith(`${WORKSPACE}/`)) return null
  if (p.split('/').some((seg) => seg === '..')) return null
  return p
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function addFileRoutes(
  r: Hono,
  orchestrator: SandboxOrchestrator,
  mgr: SessionManager,
  _fanout: SessionFanout,
): void {
  // GET /:id/files?path=<dir>  — list directory
  r.get('/:id/files', async (c) => {
    const sid = c.req.param('id')
    const rawPath = c.req.query('path') ?? WORKSPACE
    const path = validatePath(rawPath)
    if (!path) return c.json({ error: 'invalid path' }, 400)

    const session = await mgr.get(sid)
    if (!session) return c.json({ error: 'not found' }, 404)

    try {
      const ctx = await orchestrator.ensureContainer(sid)
      if (!ctx.rpcClient) return c.json({ error: 'no sandbox' }, 503)

      const result = await ctx.rpcClient.call<string[]>('list_dir', { path })
      if (!result.ok) return c.json({ error: result.error }, 500)

      const entries = (result.value ?? []).slice(0, 1000).map((name) => ({
        name: name.endsWith('/') ? name.slice(0, -1) : name,
        kind: name.endsWith('/') ? 'dir' : 'file',
      }))
      return c.json(entries)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'error' }, 500)
    }
  })

  // GET /:id/files/content?path=<file>  — read file
  r.get('/:id/files/content', async (c) => {
    const sid = c.req.param('id')
    const rawPath = c.req.query('path') ?? ''
    const path = validatePath(rawPath)
    if (!path) return c.json({ error: 'invalid path' }, 400)

    const session = await mgr.get(sid)
    if (!session) return c.json({ error: 'not found' }, 404)

    try {
      const ctx = await orchestrator.ensureContainer(sid)
      if (!ctx.rpcClient) return c.json({ error: 'no sandbox' }, 503)

      const result = await ctx.rpcClient.call<string>('read_file', { path })
      if (!result.ok) return c.json({ error: result.error }, 404)

      const content = result.value ?? ''
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > MAX_FILE_BYTES) return c.json({ error: 'file too large for editor (> 5 MB)' }, 413)

      return c.json({ content, mtime: Date.now(), sha: sha256(content) })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'error' }, 500)
    }
  })

  // PUT /:id/files/content  — save file (body: { path, content, baseSha? })
  r.put('/:id/files/content', async (c) => {
    const sid = c.req.param('id')
    let body: unknown
    try { body = await c.req.json() } catch { return c.json({ error: 'invalid json' }, 400) }

    const b = body as Record<string, unknown>
    const path = validatePath(typeof b['path'] === 'string' ? b['path'] : '')
    if (!path) return c.json({ error: 'invalid path' }, 400)
    const content = typeof b['content'] === 'string' ? b['content'] : null
    if (content === null) return c.json({ error: 'content (string) required' }, 400)
    const baseSha = typeof b['baseSha'] === 'string' ? b['baseSha'] : undefined

    const session = await mgr.get(sid)
    if (!session) return c.json({ error: 'not found' }, 404)

    try {
      const ctx = await orchestrator.ensureContainer(sid)
      if (!ctx.rpcClient) return c.json({ error: 'no sandbox' }, 503)

      if (baseSha !== undefined) {
        const readResult = await ctx.rpcClient.call<string>('read_file', { path })
        if (readResult.ok && readResult.value !== undefined) {
          const currentSha = sha256(readResult.value)
          if (currentSha !== baseSha) {
            return c.json({
              error: 'conflict',
              content: readResult.value,
              sha: currentSha,
              mtime: Date.now(),
            }, 409)
          }
        }
      }

      const result = await ctx.rpcClient.call<{ path: string; bytes: number }>('write_file', { path, content })
      if (!result.ok) return c.json({ error: result.error }, 500)

      return c.json({ mtime: Date.now(), sha: sha256(content) })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'error' }, 500)
    }
  })

  // DELETE /:id/files  — delete file (body: { path })
  r.delete('/:id/files', async (c) => {
    const sid = c.req.param('id')
    let body: unknown
    try { body = await c.req.json() } catch { return c.json({ error: 'invalid json' }, 400) }

    const b = body as Record<string, unknown>
    const path = validatePath(typeof b['path'] === 'string' ? b['path'] : '')
    if (!path) return c.json({ error: 'invalid path' }, 400)

    const session = await mgr.get(sid)
    if (!session) return c.json({ error: 'not found' }, 404)

    try {
      const ctx = await orchestrator.ensureContainer(sid)
      if (!ctx.rpcClient) return c.json({ error: 'no sandbox' }, 503)

      const result = await ctx.rpcClient.call<{ ok: boolean }>('delete_file', { path })
      if (!result.ok) return c.json({ error: result.error }, 500)

      return c.json({ ok: true })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'error' }, 500)
    }
  })

  // POST /:id/files/move  — rename/move (body: { from, to })
  r.post('/:id/files/move', async (c) => {
    const sid = c.req.param('id')
    let body: unknown
    try { body = await c.req.json() } catch { return c.json({ error: 'invalid json' }, 400) }

    const b = body as Record<string, unknown>
    const from = validatePath(typeof b['from'] === 'string' ? b['from'] : '')
    const to = validatePath(typeof b['to'] === 'string' ? b['to'] : '')
    if (!from || !to) return c.json({ error: 'invalid path' }, 400)

    const session = await mgr.get(sid)
    if (!session) return c.json({ error: 'not found' }, 404)

    try {
      const ctx = await orchestrator.ensureContainer(sid)
      if (!ctx.rpcClient) return c.json({ error: 'no sandbox' }, 503)

      const result = await ctx.rpcClient.call<{ ok: boolean }>('move_file', { from, to })
      if (!result.ok) return c.json({ error: result.error }, 500)

      return c.json({ ok: true })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'error' }, 500)
    }
  })
}
