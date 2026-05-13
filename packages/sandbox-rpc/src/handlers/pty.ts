import type { WebSocket } from 'ws'
import type * as NodePtyTypes from 'node-pty'
import type { PtyControl, PtyEvent } from '../protocol.js'
import type { Workspace } from '../workspace.js'

// The esbuild bundle banner provides a CommonJS-compatible `require` at module scope.
// Using it (rather than a fresh createRequire) avoids a duplicate-identifier error
// when the banner and this file both try to declare createRequire.
declare const require: (id: string) => unknown
const pty = require('node-pty') as typeof NodePtyTypes

const MAX_BYTES_PER_SEC = 1_000_000   // 1 MB/s
const MAX_BUFFER_BYTES = 4_000_000    // 4 MB
const IDLE_TIMEOUT_MS = 5 * 60_000    // 5 minutes

interface ThrottleState {
  bytesSent: number
  windowStart: number
  buffer: string
  dropped: boolean
}

interface PtyState {
  term: NodePtyTypes.IPty
  throttle: ThrottleState
  idleTimer: NodeJS.Timeout
}

export function makePtyManager(workspace: Workspace, ws: WebSocket) {
  const ptys = new Map<string, PtyState>()

  function sendEvent(ev: PtyEvent) {
    if (ws.readyState !== ws.OPEN) return
    try { ws.send(JSON.stringify(ev)) } catch { /* socket closing */ }
  }

  function flushBuffer(ptyId: string, state: PtyState) {
    if (state.throttle.buffer.length === 0) return
    sendEvent({ kind: 'pty:output', ptyId, data: state.throttle.buffer })
    state.throttle.buffer = ''
  }

  function throttledOutput(ptyId: string, state: PtyState, data: string) {
    const now = Date.now()
    if (now - state.throttle.windowStart >= 1000) {
      // New window — flush buffer first, then reset counters
      flushBuffer(ptyId, state)
      state.throttle.bytesSent = 0
      state.throttle.windowStart = now
      state.throttle.dropped = false
    }
    const dataBytes = Buffer.byteLength(data, 'utf8')
    if (state.throttle.bytesSent + dataBytes <= MAX_BYTES_PER_SEC) {
      state.throttle.bytesSent += dataBytes
      flushBuffer(ptyId, state)
      sendEvent({ kind: 'pty:output', ptyId, data })
    } else if (state.throttle.buffer.length + dataBytes <= MAX_BUFFER_BYTES) {
      state.throttle.buffer += data
    } else if (!state.throttle.dropped) {
      state.throttle.dropped = true
      sendEvent({ kind: 'pty:error', ptyId, message: 'output rate exceeded; some output dropped' })
    }
  }

  function resetIdle(ptyId: string, state: PtyState) {
    clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => closePty(ptyId), IDLE_TIMEOUT_MS)
  }

  function closePty(ptyId: string) {
    const state = ptys.get(ptyId)
    if (!state) return
    clearTimeout(state.idleTimer)
    ptys.delete(ptyId)
    try { state.term.kill() } catch { /* already gone */ }
  }

  return {
    handle(msg: PtyControl) {
      switch (msg.kind) {
        case 'pty:open': {
          if (ptys.has(msg.ptyId)) {
            sendEvent({ kind: 'pty:error', ptyId: msg.ptyId, message: 'PTY already open' })
            return
          }
          try {
            const cwd = msg.cwd ?? workspace.root
            const term = pty.spawn(msg.shell ?? 'bash', [], {
              name: 'xterm-256color',
              cols: Math.max(1, msg.cols || 80),
              rows: Math.max(1, msg.rows || 24),
              cwd,
              env: { ...process.env as Record<string, string>, TERM: 'xterm-256color' },
            })
            const state: PtyState = {
              term,
              throttle: { bytesSent: 0, windowStart: Date.now(), buffer: '', dropped: false },
              idleTimer: setTimeout(() => closePty(msg.ptyId), IDLE_TIMEOUT_MS),
            }
            ptys.set(msg.ptyId, state)

            term.onData((data: string) => {
              const s = ptys.get(msg.ptyId)
              if (!s) return
              resetIdle(msg.ptyId, s)
              throttledOutput(msg.ptyId, s, data)
            })

            term.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) => {
              const s = ptys.get(msg.ptyId)
              if (s) {
                flushBuffer(msg.ptyId, s)
                clearTimeout(s.idleTimer)
                ptys.delete(msg.ptyId)
              }
              sendEvent({ kind: 'pty:exit', ptyId: msg.ptyId, exitCode: exitCode ?? null, signal: signal ?? null })
            })

            sendEvent({ kind: 'pty:opened', ptyId: msg.ptyId, pid: term.pid })
          } catch (err) {
            sendEvent({ kind: 'pty:error', ptyId: msg.ptyId, message: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        case 'pty:input': {
          const state = ptys.get(msg.ptyId)
          if (!state) return
          resetIdle(msg.ptyId, state)
          try { state.term.write(msg.data) } catch { /* dead */ }
          return
        }

        case 'pty:resize': {
          const state = ptys.get(msg.ptyId)
          if (!state) return
          const cols = Math.max(1, msg.cols)
          const rows = Math.max(1, msg.rows)
          try { state.term.resize(cols, rows) } catch { /* dead */ }
          return
        }

        case 'pty:close': {
          closePty(msg.ptyId)
          return
        }
      }
    },

    cleanup() {
      for (const [ptyId] of [...ptys]) {
        closePty(ptyId)
      }
    },
  }
}
