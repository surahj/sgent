import type WebSocket from 'ws'
import type { ServerEvent } from './protocol.js'

const RING_BUFFER_CAP = 256

interface BufferedEvent {
  eventId: number
  event: ServerEvent
}

/**
 * Per-session fan-out of ServerEvents. Holds a ring buffer per session so a
 * reconnecting client can replay missed events via `since=<lastEventId>`.
 *
 * Events without a sessionId scope (e.g. global error from auth) are not the
 * fanout's concern — they're sent directly on the WebSocket.
 */
export class SessionFanout {
  private subs = new Map<string, Set<WebSocket>>()
  private buffers = new Map<string, BufferedEvent[]>()
  private nextId = new Map<string, number>()

  /** Publish an event to a session. Returns the assigned eventId. */
  publish(sessionId: string, event: ServerEvent): number {
    const id = (this.nextId.get(sessionId) ?? 0) + 1
    this.nextId.set(sessionId, id)

    let buf = this.buffers.get(sessionId)
    if (!buf) {
      buf = []
      this.buffers.set(sessionId, buf)
    }
    buf.push({ eventId: id, event })
    if (buf.length > RING_BUFFER_CAP) buf.shift()

    const subs = this.subs.get(sessionId)
    if (subs) {
      const payload = JSON.stringify({ ...event, eventId: id })
      for (const ws of subs) {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(payload)
          } catch {
            // best effort — socket cleanup happens on close handler
          }
        }
      }
    }
    return id
  }

  /**
   * Subscribe a socket. If `since` is provided, replay buffered events
   * with eventId > since. Returns true if all missed events were replayable;
   * false if the client lagged past the buffer cap (caller should send
   * an unrecoverable error so the client reloads from REST).
   */
  subscribe(sessionId: string, ws: WebSocket, since: number | undefined): { fullReplay: boolean; lastEventId: number } {
    let subs = this.subs.get(sessionId)
    if (!subs) {
      subs = new Set()
      this.subs.set(sessionId, subs)
    }
    subs.add(ws)

    const buf = this.buffers.get(sessionId) ?? []
    const lastEventId = this.nextId.get(sessionId) ?? 0
    if (since === undefined) return { fullReplay: true, lastEventId }

    // If the oldest buffered event is already past `since`, the client missed
    // events that we no longer have. Signal incomplete replay.
    const oldest = buf[0]?.eventId ?? lastEventId + 1
    const fullReplay = oldest <= since + 1

    for (const { eventId, event } of buf) {
      if (eventId <= since) continue
      try {
        ws.send(JSON.stringify({ ...event, eventId }))
      } catch {
        // socket closed mid-replay; let the close handler clean up
        break
      }
    }
    return { fullReplay, lastEventId }
  }

  unsubscribe(sessionId: string, ws: WebSocket): void {
    const subs = this.subs.get(sessionId)
    if (!subs) return
    subs.delete(ws)
    if (subs.size === 0) this.subs.delete(sessionId)
  }

  /** Id of the most recent event published to a session (0 if none). */
  lastEventId(sessionId: string): number {
    return this.nextId.get(sessionId) ?? 0
  }

  /** Test/debug helpers. */
  subscriberCount(sessionId: string): number {
    return this.subs.get(sessionId)?.size ?? 0
  }

  bufferSize(sessionId: string): number {
    return this.buffers.get(sessionId)?.length ?? 0
  }

  /** Drop all state for a session — used on session deletion. */
  clear(sessionId: string): void {
    this.subs.delete(sessionId)
    this.buffers.delete(sessionId)
    this.nextId.delete(sessionId)
  }

  /** For boot-time reset — phase 14 stale-prompt purge relies on this. */
  clearAll(): void {
    this.subs.clear()
    this.buffers.clear()
    this.nextId.clear()
  }
}
