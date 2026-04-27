import { readdir } from 'node:fs/promises'
import type { Handler, HandlerResult } from '../protocol.js'
import { Workspace, WorkspaceEscape } from '../workspace.js'

export function makeListDirHandler(ws: Workspace): Handler {
  return async function listDirHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    const path = typeof o['path'] === 'string' ? o['path'] : '/'

    try {
      const abs = ws.resolve(path)
      const entries = await readdir(abs, { withFileTypes: true })
      const names = entries.map((e) => (e.isDirectory() ? e.name + '/' : e.name)).sort()
      return { ok: true, value: names }
    } catch (err) {
      if (err instanceof WorkspaceEscape) return { ok: false, error: err.message }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
