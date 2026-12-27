import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createWsClient } from '../ws.js'

// v1.0 phase 34 (acceptance, bug E): after a backend restart the client's
// resync did disconnect() + connect(); the old socket reported its close a
// moment later, which scheduled a reconnect, so two sockets were open and
// every event arrived twice (doubled text, a stale twin of each tool card).

/** Like a browser's: close() reports onclose asynchronously. */
class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static all: FakeSocket[] = []
  readyState = FakeSocket.CONNECTING
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) { FakeSocket.all.push(this) }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.() }
  receive(ev: unknown) { this.onmessage?.({ data: JSON.stringify(ev) }) }
  send(d: string) { this.sent.push(d) }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSING
    setTimeout(() => this.serverClose(), 5)
  }
  serverClose() { this.readyState = FakeSocket.CLOSED; this.onclose?.() }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const openSockets = () => FakeSocket.all.filter((s) => s.readyState === FakeSocket.OPEN)
const agentEvent = (eventId: number) => ({
  type: 'agent', sessionId: 's1', eventId, event: { type: 'text_delta', delta: 'hi' },
})

const realWs = globalThis.WebSocket
beforeEach(() => {
  FakeSocket.all = []
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
})
afterEach(() => { (globalThis as { WebSocket: unknown }).WebSocket = realWs })

function client() {
  const c = createWsClient({ url: 'ws://x/ws' })
  const got: number[] = []
  c.on('agent', (ev) => { got.push((ev as { eventId: number }).eventId) })
  return { c, got }
}

describe('ws client', () => {
  it('disconnect + connect leaves one socket, even when the old one reports its close late', async () => {
    const { c, got } = client()
    c.connect('s1')
    FakeSocket.all[0]!.open()
    c.disconnect()
    c.connect('s1', 7)
    FakeSocket.all[1]!.open()
    await sleep(1_600) // past the longest first reconnect delay
    expect(FakeSocket.all).toHaveLength(2)
    expect(openSockets()).toHaveLength(1)
    expect(FakeSocket.all[1]!.url).toContain('since=7')

    FakeSocket.all[1]!.receive(agentEvent(8))
    expect(got).toEqual([8])
    c.disconnect()
  })

  it('ignores events from a socket that is no longer current', async () => {
    const { c, got } = client()
    c.connect('s1')
    const old = FakeSocket.all[0]!
    old.open()
    c.connect('s2')
    FakeSocket.all[1]!.open()
    old.receive(agentEvent(99)) // still in flight on the old socket
    FakeSocket.all[1]!.receive(agentEvent(1))
    expect(got).toEqual([1])
    c.disconnect()
  })

  it('still reconnects when the server drops the connection, resuming from the last event', async () => {
    const { c } = client()
    c.connect('s1')
    const first = FakeSocket.all[0]!
    first.open()
    first.receive(agentEvent(5))
    first.serverClose()
    await sleep(1_100)
    expect(FakeSocket.all).toHaveLength(2)
    expect(FakeSocket.all[1]!.url).toContain('since=5')
    c.disconnect()
  })

  it('connect() during a pending reconnect cancels it', async () => {
    const { c } = client()
    c.connect('s1')
    FakeSocket.all[0]!.open()
    FakeSocket.all[0]!.serverClose() // reconnect scheduled
    c.connect('s1')
    FakeSocket.all[1]!.open()
    await sleep(1_600)
    expect(FakeSocket.all).toHaveLength(2)
    expect(openSockets()).toHaveLength(1)

    // …and the client can still reconnect later (the flag was reset).
    FakeSocket.all[1]!.serverClose()
    await sleep(1_100)
    expect(FakeSocket.all).toHaveLength(3)
    c.disconnect()
  })

  it('queues commands while disconnected and sends them on the current socket', async () => {
    const { c } = client()
    c.connect('s1')
    c.send({ type: 'agent:abort' })
    FakeSocket.all[0]!.open()
    expect(FakeSocket.all[0]!.sent).toEqual([JSON.stringify({ type: 'agent:abort' })])
    c.disconnect()
  })
})
