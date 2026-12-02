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
// Interactive terminals only. Dev servers (spawnCommand) are exempt: a quiet
// server, e.g. `python3 -m http.server` with no traffic, prints nothing for
// minutes and must not be killed for it. They end via abort_process or
// container teardown.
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
  // null = no idle timeout (dev servers).
  idleTimer: NodeJS.Timeout | null
}

/**
 * Process-level PTY store. PTYs are keyed by ptyId and survive individual
 * WS connections — a backend restart (tsx --watch) closes the WS but does
 * not kill running dev servers. The new connection reattaches by calling
 * attachWs(); PTY output is silently buffered (dropped per throttle rules)
 * while no WS is attached.
 */
export function createPtyStore(workspace: Workspace) {
  const ptys = new Map<string, PtyState>()
  // Mutable reference to the current live WS. Updated on each new connection.
  let currentWs: WebSocket | null = null

  function sendEvent(ev: PtyEvent) {
    const ws = currentWs
    if (!ws || ws.readyState !== ws.OPEN) return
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
    if (state.idleTimer === null) return
    clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => closePty(ptyId), IDLE_TIMEOUT_MS)
  }

  function closePty(ptyId: string) {
    const state = ptys.get(ptyId)
    if (!state) return
    if (state.idleTimer) clearTimeout(state.idleTimer)
    ptys.delete(ptyId)
    try { state.term.kill() } catch { /* already gone */ }
  }

  /**
   * Spawn an arbitrary command in a PTY without going through the pty:open
   * control message. Used by the start_dev_server RPC: the agent picks the
   * command, we wrap it in `bash -c` so shell features (pipes, &&) work, and
   * stream output back over the same `pty:*` channel the terminal pane uses.
   *
   * Returns `null` if the spawn failed (which is reported as an RPC error
   * rather than a pty:error event so the agent's tool wrapper can surface it).
   */
  function spawnCommand(args: {
    ptyId: string
    command: string
    cwd?: string
    cols?: number
    rows?: number
  }): { pid: number } | { error: string } {
    if (ptys.has(args.ptyId)) return { error: 'PTY id already in use' }
    try {
      const cwd = args.cwd ?? workspace.root
      const term = pty.spawn('bash', ['-lc', args.command], {
        name: 'xterm-256color',
        cols: Math.max(1, args.cols || 120),
        rows: Math.max(1, args.rows || 30),
        cwd,
        env: { ...process.env as Record<string, string>, TERM: 'xterm-256color' },
      })
      const state: PtyState = {
        term,
        throttle: { bytesSent: 0, windowStart: Date.now(), buffer: '', dropped: false },
        idleTimer: null,
      }
      ptys.set(args.ptyId, state)

      // Emit a synthetic pty:opened so the agent's onPtyEvent subscribers
      // see the same lifecycle as a user-opened terminal.
      sendEvent({ kind: 'pty:opened', ptyId: args.ptyId, pid: term.pid })

      term.onData((data: string) => {
        const s = ptys.get(args.ptyId)
        if (!s) return
        resetIdle(args.ptyId, s)
        throttledOutput(args.ptyId, s, data)
      })

      term.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) => {
        const s = ptys.get(args.ptyId)
        if (s) {
          flushBuffer(args.ptyId, s)
          if (s.idleTimer) clearTimeout(s.idleTimer)
          ptys.delete(args.ptyId)
        }
        sendEvent({ kind: 'pty:exit', ptyId: args.ptyId, exitCode: exitCode ?? null, signal: signal ?? null })
      })

      return { pid: term.pid }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  return {
    /** Called on each new WS connection. Switches output to the new socket. */
    attachWs(ws: WebSocket) {
      currentWs = ws
    },

    /** Called when the WS closes. PTYs keep running; output is silently dropped. */
    detachWs() {
      currentWs = null
    },

    spawnCommand,
    closePty,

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
                if (s.idleTimer) clearTimeout(s.idleTimer)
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

    /** Kill all PTYs. Called when the container is actually being torn down. */
    cleanup() {
      for (const [ptyId] of [...ptys]) {
        closePty(ptyId)
      }
    },
  }
}

/** Convenience alias that creates a store and immediately attaches the given WS. */
export function makePtyManager(workspace: Workspace, ws: WebSocket) {
  const store = createPtyStore(workspace)
  store.attachWs(ws)
  return store
}
