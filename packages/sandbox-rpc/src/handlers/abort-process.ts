import type { Handler, HandlerResult } from '../protocol.js'

// We import a thunk for the PTY manager so the handler can optionally close
// the PTY when the caller knows the ptyId. The thunk indirection avoids a
// circular import with server.ts where the per-connection ptyMgr is built.
export interface AbortProcessDeps {
  closePty?: (ptyId: string) => void
}

export function makeAbortProcessHandler(deps: AbortProcessDeps = {}): Handler {
  return async function abortProcessHandler(input: unknown): Promise<HandlerResult> {
    if (typeof input !== 'object' || input === null) {
      return { ok: false, error: 'Invalid input: expected object' }
    }
    const o = input as Record<string, unknown>

    // PID is required. ptyId is optional — when supplied, we also close the
    // PTY so the terminal pane sees a `pty:exit` event.
    const pid = o['pid']
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      return { ok: false, error: 'Invalid input: pid must be a positive integer' }
    }
    const ptyId = typeof o['ptyId'] === 'string' ? (o['ptyId'] as string) : undefined

    // Send SIGTERM. The container is the PID namespace root, so we can only
    // signal processes spawned by us — no escape risk.
    let killed = false
    try {
      process.kill(pid, 'SIGTERM')
      killed = true
    } catch (err) {
      const code = (err as { code?: string } | null)?.code
      if (code === 'ESRCH') {
        // Already gone — idempotent success. The tool wrapper relies on this
        // exact "ESRCH" substring to know not to bubble an error.
        return { ok: false, error: `ESRCH: no such process (pid=${pid})` }
      }
      if (code === 'EPERM') {
        return { ok: false, error: `EPERM: not permitted to signal pid=${pid}` }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    if (ptyId && deps.closePty) deps.closePty(ptyId)
    return { ok: true, value: { killed } }
  }
}
