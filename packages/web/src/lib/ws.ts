import { z } from 'zod'
import type { AgentEvent, PermissionPromptDto } from './types.js'

// ── Wire event schema (server → client) ──────────────────────────────────────

const wireEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), sessionId: z.string(), lastEventId: z.number(), serverStartedAt: z.number() }),
  z.object({ type: z.literal('pong') }),
  z.object({ type: z.literal('agent'), event: z.record(z.unknown()), eventId: z.number() }),
  z.object({ type: z.literal('permission:prompt'), promptId: z.string(), tool: z.string(), input: z.unknown(), reason: z.string(), serverStartedAt: z.number(), eventId: z.number() }),
  z.object({ type: z.literal('file:changed'), path: z.string(), mtime: z.number(), eventId: z.number() }),
  z.object({ type: z.literal('pty:opened'), ptyId: z.string(), pid: z.number(), eventId: z.number() }),
  z.object({ type: z.literal('pty:output'), ptyId: z.string(), data: z.string(), eventId: z.number() }),
  z.object({ type: z.literal('pty:exit'), ptyId: z.string(), exitCode: z.number().nullable(), eventId: z.number() }),
  z.object({ type: z.literal('pty:error'), ptyId: z.string(), message: z.string(), eventId: z.number() }),
  z.object({ type: z.literal('error'), message: z.string(), recoverable: z.boolean(), eventId: z.number() }),
  z.object({ type: z.literal('session:renamed'), sessionId: z.string(), title: z.string(), eventId: z.number() }),
  z.object({ type: z.literal('session:cleared'), sessionId: z.string(), eventId: z.number() }),
])

export type WireEvent = z.infer<typeof wireEventSchema>

// ── Client command types ──────────────────────────────────────────────────────

export type ClientCommand =
  | { type: 'user:message'; content: string }
  | { type: 'agent:abort' }
  | { type: 'permission:decision'; promptId: string; decision: string; pattern?: string }
  | { type: 'pty:open'; ptyId: string; cols: number; rows: number; cwd?: string }
  | { type: 'pty:input'; ptyId: string; data: string }
  | { type: 'pty:resize'; ptyId: string; cols: number; rows: number }
  | { type: 'pty:close'; ptyId: string }
  | { type: 'ping' }

// ── Event listener map ────────────────────────────────────────────────────────

type EventHandler<T extends WireEvent> = (ev: T) => void
type AnyHandler = EventHandler<WireEvent>

// ── WsClient ─────────────────────────────────────────────────────────────────

export interface WsClient {
  connect(sessionId: string, since?: number): void
  disconnect(): void
  send(cmd: ClientCommand): void
  on<K extends WireEvent['type']>(type: K, fn: EventHandler<Extract<WireEvent, { type: K }>>) : () => void
}

const MAX_QUEUE = 50
const PING_INTERVAL_MS = 25_000
const PONG_TIMEOUT_MS = 60_000
const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 30_000

export function createWsClient(opts: { url: string }): WsClient {
  let ws: WebSocket | null = null
  let sessionId = ''
  let lastEventId = 0
  let reconnecting = false
  let stopped = false

  // backoff state
  let attempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  // heartbeat
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let lastPongAt = 0

  // outbound queue (messages sent while disconnected)
  const queue: ClientCommand[] = []

  // listeners: type → set of handlers
  const listeners = new Map<string, Set<AnyHandler>>()

  function emit(ev: WireEvent) {
    const set = listeners.get(ev.type)
    if (set) {
      for (const fn of set) fn(ev)
    }
  }

  function backoffMs(): number {
    const exp = Math.min(attempt, 10)
    const base = Math.min(BACKOFF_BASE_MS * 2 ** exp, BACKOFF_CAP_MS)
    return base / 2 + Math.random() * (base / 2)
  }

  function stopHeartbeat() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
  }

  function startHeartbeat() {
    stopHeartbeat()
    lastPongAt = Date.now()
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      if (Date.now() - lastPongAt > PONG_TIMEOUT_MS) {
        console.warn('[ws] pong timeout — force-reconnecting')
        ws.close()
        return
      }
      ws.send(JSON.stringify({ type: 'ping' }))
    }, PING_INTERVAL_MS)
  }

  function scheduleReconnect() {
    if (stopped || reconnecting) return
    reconnecting = true
    const delay = backoffMs()
    attempt++
    reconnectTimer = setTimeout(() => {
      reconnecting = false
      doConnect()
    }, delay)
  }

  /** Forget the current socket (its late events are ignored) and any pending reconnect. */
  function dropSocket() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    reconnecting = false
    stopHeartbeat()
    const old = ws
    ws = null
    old?.close()
  }

  function doConnect() {
    if (stopped || !sessionId) return
    const url = `${opts.url}?session=${encodeURIComponent(sessionId)}&since=${lastEventId}`
    // Every handler checks it still belongs to the current socket. A socket
    // closed by disconnect() reports its close later, after connect() has
    // opened the next one: acting on it opened a second socket, and with two
    // open every event arrived twice (doubled text and tool cards after a
    // backend restart; v1.0 acceptance).
    const sock = new WebSocket(url)
    ws = sock

    sock.onopen = () => {
      if (ws !== sock) return
      attempt = 0
      startHeartbeat()
      // flush queued commands
      while (queue.length > 0) {
        const cmd = queue.shift()!
        sock.send(JSON.stringify(cmd))
      }
    }

    sock.onmessage = (e) => {
      if (ws !== sock) return
      let raw: unknown
      try { raw = JSON.parse(e.data as string) } catch {
        console.error('[ws] malformed JSON'); return
      }
      const result = wireEventSchema.safeParse(raw)
      if (!result.success) {
        console.error('[ws] unknown event shape', raw); return
      }
      const ev = result.data
      if (ev.type === 'pong') lastPongAt = Date.now()
      if ('eventId' in ev && typeof ev.eventId === 'number') {
        lastEventId = Math.max(lastEventId, ev.eventId)
      }
      emit(ev)
    }

    sock.onclose = () => {
      if (ws !== sock) return
      stopHeartbeat()
      if (!stopped) scheduleReconnect()
    }

    sock.onerror = () => {
      // onclose fires next; nothing extra needed
    }
  }

  return {
    connect(sid: string, since = 0) {
      dropSocket()
      sessionId = sid
      lastEventId = since
      stopped = false
      attempt = 0
      doConnect()
    },

    disconnect() {
      stopped = true
      queue.length = 0
      dropSocket()
    },

    send(cmd: ClientCommand) {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(cmd))
      } else {
        if (queue.length >= MAX_QUEUE) {
          console.warn('[ws] outbound queue full — dropping oldest message')
          queue.shift()
        }
        queue.push(cmd)
      }
    },

    on<K extends WireEvent['type']>(type: K, fn: EventHandler<Extract<WireEvent, { type: K }>>) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn as AnyHandler)
      return () => listeners.get(type)?.delete(fn as AnyHandler)
    },
  }
}

// ── Singleton for the app ─────────────────────────────────────────────────────

export const wsClient = createWsClient({ url: '/ws' })

// ── Helpers for store ─────────────────────────────────────────────────────────

export function agentEventFromWire(ev: Extract<WireEvent, { type: 'agent' }>): AgentEvent {
  return ev.event as AgentEvent
}

export function promptFromWire(ev: Extract<WireEvent, { type: 'permission:prompt' }>): PermissionPromptDto {
  return { promptId: ev.promptId, tool: ev.tool, input: ev.input, reason: ev.reason }
}
