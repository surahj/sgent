import { rm } from 'node:fs/promises'
import type { Handler, HandlerResult } from '../protocol.js'
import { Workspace, WorkspaceEscape } from '../workspace.js'

export function makeDeleteFileHandler(ws: Workspace): Handler {
  return async function deleteFileHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    const path = typeof o['path'] === 'string' ? o['path'] : null
    if (!path) return { ok: false, error: 'path (string) required' }

    try {
      const abs = ws.resolve(path)
      await rm(abs, { recursive: true, force: true })
      return { ok: true, value: { ok: true } }
    } catch (err) {
      if (err instanceof WorkspaceEscape) return { ok: false, error: err.message }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
