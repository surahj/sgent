import type { IncomingMessage } from 'node:http'
import type { Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { SandboxOrchestrator } from '@sgent/core'
import type { AuthDeps } from '../auth.js'
import { isAllowedOrigin, isAuthorizedForWs } from '../auth.js'
import type { SessionManager } from '../sessions/manager.js'
import { parseClientCommand } from './protocol.js'
import type { ControlEvent } from './protocol.js'
import type { SessionFanout } from './fanout.js'
import { PtyRelay } from './pty-relay.js'

const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_TIMEOUT_MS = 60_000

export interface WsServerOptions {
  fanout: SessionFanout
  manager: SessionManager
  orchestrator: SandboxOrchestrator
  auth: AuthDeps
  serverStartedAt: number
}

interface SocketState {
  sessionId: string
  alive: boolean
  lastPingAt: number
}

/**
 * Attach the sgent WS server to an existing http.Server. Path: `/ws`.
 * Query params: `session=<id>`, `since=<eventId?>`.
 */
export function attachWsServer(server: Server, opts: WsServerOptions): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true })
  const relay = new PtyRelay(opts.orchestrator, opts.fanout)

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/ws') {
      socket.destroy()
      return
    }
    // A WebSocket isn't bound by CORS: without this any page (a preview,
    // another site) could connect and drive the agent.
    if (!isAllowedOrigin(opts.auth, req.headers.origin, req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    if (!isAuthorizedForWs(opts.auth, req.headers.cookie)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    const sessionId = url.searchParams.get('session')
    if (!sessionId) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const sinceParam = url.searchParams.get('since')
      const since = sinceParam !== null && /^\d+$/.test(sinceParam) ? Number(sinceParam) : undefined
      wss.emit('connection', ws, req)
      handleConnection(ws, sessionId, since, opts, relay)
    })
  })

  return wss
}

function send(ws: WebSocket, ev: ControlEvent): void {
  if (ws.readyState !== ws.OPEN) return
  try {
    ws.send(JSON.stringify(ev))
  } catch {
    // socket closing
  }
}

function handleConnection(
  ws: WebSocket,
  sessionId: string,
  since: number | undefined,
  opts: WsServerOptions,
  relay: PtyRelay,
): void {
  const state: SocketState = { sessionId, alive: true, lastPingAt: Date.now() }

  // Subscribe + send hello first. Subscribe also replays buffered events to
  // this socket if `since` is set.
  const result = opts.fanout.subscribe(sessionId, ws, since)
  send(ws, {
    type: 'hello',
    sessionId,
    lastEventId: result.lastEventId,
    serverStartedAt: opts.serverStartedAt,
  })

  if (since !== undefined && !result.fullReplay) {
    // Client lagged past ring buffer cap; phase 13 swaps in DB-backed replay.
    try {
      ws.send(JSON.stringify({ type: 'error', message: 'replay window exceeded; reload from REST', recoverable: false }))
    } catch {
      // best effort
    }
  }

  const heartbeat = setInterval(() => {
    if (!state.alive && Date.now() - state.lastPingAt > HEARTBEAT_TIMEOUT_MS) {
      ws.terminate()
      return
    }
    state.alive = false
    state.lastPingAt = Date.now()
    try {
      ws.ping()
    } catch {
      // socket gone
    }
  }, HEARTBEAT_INTERVAL_MS)

  ws.on('pong', () => {
    state.alive = true
  })

  ws.on('message', async (raw) => {
    const text = raw.toString('utf8')
    const parsed = parseClientCommand(text)
    if (!parsed.ok) {
      try {
        ws.send(JSON.stringify({ type: 'error', message: parsed.error, recoverable: true }))
      } catch {
        // best effort
      }
      return
    }
    const cmd = parsed.cmd
    switch (cmd.type) {
      case 'ping':
        send(ws, { type: 'pong' })
        return
      case 'user:message': {
        const r = await opts.manager.sendMessage(sessionId, cmd.content)
        if (!r.accepted) {
          try {
            ws.send(
              JSON.stringify({
                type: 'error',
                message: r.reason === 'turn_in_flight' ? 'turn already in flight' : 'session not found',
                recoverable: r.reason === 'turn_in_flight',
              }),
            )
          } catch {
            // best effort
          }
        }
        return
      }
      case 'agent:abort':
        opts.manager.abort(sessionId)
        return
      case 'permission:decision':
        opts.manager.resolvePrompt(cmd.promptId, {
          decision: cmd.decision,
          ...(cmd.pattern !== undefined ? { pattern: cmd.pattern } : {}),
        })
        return
      case 'pty:open':
        relay.openPty(sessionId, cmd.ptyId, cmd.cols, cmd.rows, cmd.cwd)
        return
      case 'pty:input':
        relay.input(sessionId, cmd.ptyId, cmd.data)
        return
      case 'pty:resize':
        relay.resize(sessionId, cmd.ptyId, cmd.cols, cmd.rows)
        return
      case 'pty:close':
        relay.closePty(sessionId, cmd.ptyId)
        return
    }
  })

  ws.on('close', () => {
    clearInterval(heartbeat)
    opts.fanout.unsubscribe(sessionId, ws)
  })

  ws.on('error', () => {
    // close handler will fire
  })
}
