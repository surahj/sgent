import { readFile } from 'node:fs/promises'
import type { Handler, HandlerResult } from '../protocol.js'
import { Workspace, WorkspaceEscape } from '../workspace.js'

export function makeReadFileHandler(ws: Workspace): Handler {
  return async function readFileHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    if (typeof o['path'] !== 'string') {
      return { ok: false, error: 'Invalid input: path must be string' }
    }

    try {
      const abs = ws.resolve(o['path'])
      const content = await readFile(abs, 'utf8')
      return { ok: true, value: content }
    } catch (err) {
      if (err instanceof WorkspaceEscape) return { ok: false, error: err.message }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
