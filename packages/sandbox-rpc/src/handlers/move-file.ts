import { rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Handler, HandlerResult } from '../protocol.js'
import { Workspace, WorkspaceEscape } from '../workspace.js'

export function makeMoveFileHandler(ws: Workspace): Handler {
  return async function moveFileHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    const from = typeof o['from'] === 'string' ? o['from'] : null
    const to = typeof o['to'] === 'string' ? o['to'] : null
    if (!from || !to) return { ok: false, error: 'from and to (strings) required' }

    try {
      const absFrom = ws.resolve(from)
      const absTo = ws.resolve(to)
      await mkdir(dirname(absTo), { recursive: true })
      await rename(absFrom, absTo)
      return { ok: true, value: { ok: true } }
    } catch (err) {
      if (err instanceof WorkspaceEscape) return { ok: false, error: err.message }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
