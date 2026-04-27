import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Handler, HandlerResult } from '../protocol.js'
import { Workspace, WorkspaceEscape } from '../workspace.js'

export function makeWriteFileHandler(ws: Workspace): Handler {
  return async function writeFileHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>
    if (typeof o['path'] !== 'string') {
      return { ok: false, error: 'Invalid input: path must be string' }
    }
    if (typeof o['content'] !== 'string') {
      return { ok: false, error: 'Invalid input: content must be string' }
    }

    try {
      const abs = ws.resolve(o['path'])
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, o['content'], 'utf8')
      return { ok: true, value: { path: abs, bytes: o['content'].length } }
    } catch (err) {
      if (err instanceof WorkspaceEscape) return { ok: false, error: err.message }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}
