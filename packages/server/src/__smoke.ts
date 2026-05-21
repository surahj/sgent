/**
 * Phase 12 smoke test. Boots a real server (no Docker; mock provider + ctx)
 * and exercises every code path in the verification checklist.
 *
 * Run with: pnpm --filter @sgent/server smoke
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { WebSocket } from 'ws'
import {
  createFakeFsRegistry,
  SandboxOrchestrator,
  type CallModelOptions,
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
} from '@sgent/core'
import { createApp } from './app.js'
import { resolveAuth, _resetRateLimit } from './auth.js'
import { SessionManager } from './sessions/manager.js'
import { SessionFanout } from './ws/fanout.js'
import { attachWsServer } from './ws/server.js'

// ── Tiny assertion helpers ────────────────────────────────────────────────────
let passed = 0
let failed = 0
function assert(cond: unknown, label: string): void {
  if (cond) {
    passed++
    process.stdout.write('.')
  } else {
    failed++
    process.stdout.write(`\n✗ ${label}\n`)
  }
}
function eq<T>(actual: T, expected: T, label: string): void {
  if (actual === expected) {
    passed++
    process.stdout.write('.')
  } else {
    failed++
    process.stdout.write(`\n✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}\n`)
  }
}

// ── Mock LLM provider ─────────────────────────────────────────────────────────
class MockProvider implements LLMProvider {
  readonly defaultModel = 'mock-model'
  constructor(
    private readonly script: (opts: CallModelOptions) => AsyncIterable<ModelEvent>,
  ) {}
  stream(opts: CallModelOptions): AsyncIterable<ModelEvent> {
    return this.script(opts)
  }
}

function simpleResponse(text: string): MockProvider {
  return new MockProvider(async function* () {
    // Stream text in 3 chunks then a clean message_stop. No tool calls so the
    // loop terminates after this single turn.
    yield { type: 'text_delta', delta: text.slice(0, Math.floor(text.length / 3)) }
    yield { type: 'text_delta', delta: text.slice(Math.floor(text.length / 3), Math.floor((2 * text.length) / 3)) }
    yield { type: 'text_delta', delta: text.slice(Math.floor((2 * text.length) / 3)) }
    yield { type: 'message_stop', usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0 } }
  })
}

function slowResponse(text: string, holdMs: number): MockProvider {
  return new MockProvider(async function* (opts) {
    yield { type: 'text_delta', delta: text }
    // Hold so we have a window to abort. Respect the agent's signal — that's
    // the one the agentLoop wires to ctx.abortSignal and signals on /abort.
    const start = Date.now()
    while (Date.now() - start < holdMs) {
      if (opts.signal.aborted) {
        throw new Error('aborted')
      }
      await new Promise((r) => setTimeout(r, 10))
    }
    yield { type: 'message_stop', usage: { inputTokens: 50, outputTokens: 10 } }
  })
}

// ── Fake sandbox context (no Docker) ──────────────────────────────────────────
function fakeCtxFactory(_id: string): Promise<SandboxContext> {
  return Promise.resolve({
    type: 'fake-fs',
    fakeFs: new Map(),
    abortSignal: new AbortController().signal,
  })
}

// ── Boot a server pointed at the mock provider ────────────────────────────────
interface Booted {
  port: number
  baseUrl: string
  wsUrl: string
  fanout: SessionFanout
  manager: SessionManager
  close: () => Promise<void>
}

async function boot(opts: { provider: LLMProvider; password?: string; dataDir: string }): Promise<Booted> {
  const env = { ...process.env, SGENT_AUTH: opts.password ? undefined : 'none' } as NodeJS.ProcessEnv
  if (opts.password) env['SGENT_PASSWORD'] = opts.password
  else delete env['SGENT_PASSWORD']

  const auth = await resolveAuth(env, opts.dataDir)
  const isSecure = false
  const fanout = new SessionFanout()
  const orchestrator = new SandboxOrchestrator() // real, but we never call it (ctxFactory wins)
  const manager = new SessionManager({
    fanout,
    orchestrator,
    provider: opts.provider,
    registry: createFakeFsRegistry(),
    ctxFactory: fakeCtxFactory,
  })
  const app = createApp({ auth: { mode: auth, isSecure }, manager, orchestrator, fanout, serverStartedAt: Date.now() })
  const httpServer = createServer(getRequestListener(app.fetch))
  attachWsServer(httpServer, { fanout, manager, orchestrator, auth: { mode: auth, isSecure }, serverStartedAt: Date.now() })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = httpServer.address()
  if (!addr || typeof addr === 'string') throw new Error('server did not bind')
  const port = addr.port
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    fanout,
    manager,
    close: async () => {
      // Force-close any lingering WS connections so httpServer.close() can drain
      // even if a test threw before calling ws.close().
      ;(httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
      await manager.shutdown()
    },
  }
}

// ── WS test client ────────────────────────────────────────────────────────────
// A WS wrapper that buffers messages from the moment of construction so
// nothing is dropped between 'open' and the test attaching a listener.
interface BufferedWs {
  raw: WebSocket
  /** Drain matching messages, or wait until `until` matches. */
  collect(until: (msg: any) => boolean, timeoutMs?: number): Promise<any[]>
  send(data: string): void
  close(): void
}

// Free-function shim so tests can read `collectMessages(ws, until, timeout)`.
function collectMessages(ws: BufferedWs, until: (m: any) => boolean, timeoutMs?: number): Promise<any[]> {
  return ws.collect(until, timeoutMs)
}

function connectWs(url: string, cookie?: string): Promise<BufferedWs> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (cookie) headers['Cookie'] = cookie
    const ws = new WebSocket(url, { headers })

    const buffer: any[] = []
    let waiter: { until: (m: any) => boolean; out: any[]; resolve: (v: any[]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null

    ws.on('message', (raw) => {
      let m: any
      try {
        m = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (waiter) {
        waiter.out.push(m)
        if (waiter.until(m)) {
          clearTimeout(waiter.timer)
          const w = waiter
          waiter = null
          w.resolve(w.out)
        }
      } else {
        buffer.push(m)
      }
    })

    const collect = (until: (m: any) => boolean, timeoutMs = 3000): Promise<any[]> => {
      return new Promise((res, rej) => {
        const drained: any[] = []
        // Drain whatever's already buffered.
        while (buffer.length > 0) {
          const m = buffer.shift()
          drained.push(m)
          if (until(m)) {
            res(drained)
            return
          }
        }
        // Wait for more.
        const timer = setTimeout(() => {
          waiter = null
          rej(new Error(`timed out after ${timeoutMs}ms; got ${drained.length} msgs: ${JSON.stringify(drained.slice(-3))}`))
        }, timeoutMs)
        waiter = { until, out: drained, resolve: res, reject: rej, timer }
      })
    }

    const t = setTimeout(() => {
      ws.removeAllListeners()
      reject(new Error(`connectWs timed out, readyState=${ws.readyState}`))
    }, 5000)
    const onOpen = () => {
      clearTimeout(t)
      if (process.env['SGENT_WS_DEBUG']) console.error('[smoke] WS open', url)
      ws.removeListener('error', onError)
      resolve({ raw: ws, collect, send: (d) => ws.send(d), close: () => ws.close() })
    }
    const onError = (err: Error) => {
      clearTimeout(t)
      if (process.env['SGENT_WS_DEBUG']) console.error('[smoke] WS error', err.message)
      ws.removeListener('open', onOpen)
      reject(err)
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(t)
      if (process.env['SGENT_WS_DEBUG']) console.error('[smoke] WS unexpected-response', res.statusCode)
      ws.removeListener('open', onOpen)
      reject(new Error(`unexpected response ${res.statusCode}`))
    })
  })
}

// ── Tests ─────────────────────────────────────────────────────────────────────
async function testHealth(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), dataDir: tmp })
  try {
    const r = await fetch(`${b.baseUrl}/api/health`)
    eq(r.status, 200, 'health 200')
    const j = (await r.json()) as { ok: boolean; authMode: string }
    assert(j.ok === true, 'health ok=true')
    eq(j.authMode, 'none', 'health authMode=none')
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testAuthNone(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), dataDir: tmp })
  try {
    // /api/sessions should be reachable without a cookie.
    const r = await fetch(`${b.baseUrl}/api/sessions`)
    eq(r.status, 200, 'auth=none /api/sessions reachable')
    const me = await fetch(`${b.baseUrl}/api/me`)
    const meJson = (await me.json()) as { authenticated: boolean; kind: string }
    eq(meJson.authenticated, true, 'auth=none /api/me authenticated=true')
    eq(meJson.kind, 'none', 'auth=none /api/me kind=none')
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testAuthPassword(): Promise<void> {
  _resetRateLimit()
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), password: 'hunter2', dataDir: tmp })
  try {
    // Without cookie → 401 on protected routes
    const noAuth = await fetch(`${b.baseUrl}/api/sessions`)
    eq(noAuth.status, 401, 'password mode protected route 401')

    // /api/me should return authenticated=false
    const me1 = await fetch(`${b.baseUrl}/api/me`)
    const me1Json = (await me1.json()) as { authenticated: boolean }
    eq(me1Json.authenticated, false, 'password mode /api/me false without cookie')

    // Wrong password → 401
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${b.baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      })
      eq(r.status, 401, `wrong password #${i + 1} -> 401`)
    }

    // Correct password → 200 + Set-Cookie
    const ok = await fetch(`${b.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'hunter2' }),
    })
    eq(ok.status, 200, 'correct password -> 200')
    const setCookie = ok.headers.get('set-cookie') ?? ''
    assert(setCookie.includes('sgent_session='), 'set-cookie has sgent_session')
    assert(setCookie.toLowerCase().includes('httponly'), 'set-cookie has HttpOnly')
    assert(setCookie.toLowerCase().includes('samesite=lax'), 'set-cookie has SameSite=Lax')

    const cookieValue = setCookie.split(';')[0] ?? ''
    // With cookie → 200 on protected route
    const withAuth = await fetch(`${b.baseUrl}/api/sessions`, { headers: { Cookie: cookieValue } })
    eq(withAuth.status, 200, 'with cookie /api/sessions 200')

    // Rate limit kicks in on 6th attempt (we used 3 already; do 3 more → 6 total)
    for (let i = 0; i < 2; i++) {
      await fetch(`${b.baseUrl}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      })
    }
    const sixth = await fetch(`${b.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    })
    eq(sixth.status, 429, '6th login attempt -> 429')
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testSessionsCrud(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), dataDir: tmp })
  try {
    // Create
    const c = await fetch(`${b.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'test session' }),
    })
    eq(c.status, 201, 'create -> 201')
    const created = (await c.json()) as { id: string; title: string; status: string }
    assert(created.id.length > 0, 'created has id')
    eq(created.title, 'test session', 'title round-trip')
    eq(created.status, 'idle', 'initial status idle')

    // List
    const l = await fetch(`${b.baseUrl}/api/sessions`)
    eq(l.status, 200, 'list 200')
    const list = (await l.json()) as Array<{ id: string }>
    eq(list.length, 1, 'list len 1')
    eq(list[0]?.id, created.id, 'list id match')

    // Get
    const g = await fetch(`${b.baseUrl}/api/sessions/${created.id}`)
    eq(g.status, 200, 'get 200')
    const gotten = (await g.json()) as { id: string; messages: unknown[] }
    eq(gotten.id, created.id, 'get id match')
    eq(gotten.messages.length, 0, 'new session has 0 messages')

    // Get bogus
    const gb = await fetch(`${b.baseUrl}/api/sessions/does-not-exist`)
    eq(gb.status, 404, 'get bogus 404')

    // Delete
    const d = await fetch(`${b.baseUrl}/api/sessions/${created.id}`, { method: 'DELETE' })
    eq(d.status, 200, 'delete 200')
    const l2 = await fetch(`${b.baseUrl}/api/sessions`)
    const list2 = (await l2.json()) as unknown[]
    eq(list2.length, 0, 'list len 0 after delete')

    // Delete twice → 404
    const d2 = await fetch(`${b.baseUrl}/api/sessions/${created.id}`, { method: 'DELETE' })
    eq(d2.status, 404, 'delete twice 404')
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testWsLifecycle(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('hello world from agent'), dataDir: tmp })
  try {
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }

    const ws = await connectWs(`${b.wsUrl}?session=${id}`)
    // Expect hello event first
    const helloMsg = await collectMessages(ws, (m) => m.type === 'hello')
    eq(helloMsg[0].type, 'hello', 'hello received')
    eq(helloMsg[0].sessionId, id, 'hello sessionId match')
    eq(helloMsg[0].lastEventId, 0, 'hello lastEventId=0 for fresh session')
    assert(typeof helloMsg[0].serverStartedAt === 'number', 'hello serverStartedAt is number')

    // Send a message via REST and watch events stream
    const send = await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'say hi' }),
    })
    eq(send.status, 202, 'sendMessage 202')

    // Wait for the terminal event (loop completes)
    const events = await collectMessages(
      ws,
      (m) => m.type === 'agent' && m.event?.type === 'terminal',
      4000,
    )
    const eventIds = events.filter((e) => e.eventId !== undefined).map((e) => e.eventId)
    // eventIds should be strictly increasing
    let monotonic = true
    for (let i = 1; i < eventIds.length; i++) {
      if (eventIds[i]! <= eventIds[i - 1]!) monotonic = false
    }
    assert(monotonic, 'event ids strictly increasing')
    const types = events.filter((e) => e.type === 'agent').map((e) => e.event.type)
    assert(types.includes('turn_start'), 'saw turn_start')
    assert(types.includes('text_delta'), 'saw text_delta')
    assert(types.includes('terminal'), 'saw terminal')
    const terminal = events.find((e) => e.type === 'agent' && e.event.type === 'terminal')
    eq(terminal?.event.reason.type, 'completed', 'terminal reason completed')

    ws.close()
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testWsAuthRejected(): Promise<void> {
  _resetRateLimit()
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), password: 'hunter2', dataDir: tmp })
  try {
    // Create session via login first
    const login = await fetch(`${b.baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'hunter2' }),
    })
    const cookie = (login.headers.get('set-cookie')?.split(';')[0] ?? '')
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }

    // No cookie → upgrade rejected
    let rejected = false
    try {
      await connectWs(`${b.wsUrl}?session=${id}`)
    } catch {
      rejected = true
    }
    assert(rejected, 'WS upgrade without cookie rejected')

    // With cookie → connects
    const ws = await connectWs(`${b.wsUrl}?session=${id}`, cookie)
    const helloMsg = await collectMessages(ws, (m) => m.type === 'hello')
    eq(helloMsg[0].sessionId, id, 'WS with cookie hello received')
    ws.close()
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testRingBufferReplay(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('replayed text'), dataDir: tmp })
  try {
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }

    // First connection: send a message and capture events
    const ws1 = await connectWs(`${b.wsUrl}?session=${id}`)
    await collectMessages(ws1, (m) => m.type === 'hello')
    await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'first' }),
    })
    const events1 = await collectMessages(
      ws1,
      (m) => m.type === 'agent' && m.event?.type === 'terminal',
    )
    const lastId1 = events1[events1.length - 1].eventId
    ws1.close()

    // Second connection mid-stream isn't easy to test deterministically; instead,
    // reconnect after the turn ended and verify since=N replays nothing extra
    // (idempotent), and since=0 replays everything in the buffer.
    const ws2 = await connectWs(`${b.wsUrl}?session=${id}&since=${lastId1}`)
    const replay = await collectMessages(ws2, (m) => m.type === 'hello', 1500)
    // Only the hello should arrive (since N -> N+1 inclusive, and no events beyond N)
    eq(replay.length, 1, 'since=lastId replays nothing')
    eq(replay[0].lastEventId, lastId1, 'lastEventId matches first run')
    ws2.close()

    const ws3 = await connectWs(`${b.wsUrl}?session=${id}&since=0`)
    // Expect replay: every event from the first turn + hello
    const replayAll = await collectMessages(
      ws3,
      (m) => m.type === 'agent' && m.event?.type === 'terminal',
      1500,
    )
    const replayedAgentEvents = replayAll.filter((e) => e.type === 'agent')
    assert(replayedAgentEvents.length >= 3, 'since=0 replays all buffered events')
    ws3.close()
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testConcurrentSendMessage(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  // Provider that holds for ~150ms so we have a window to fire a 2nd message
  const b = await boot({ provider: slowResponse('busy', 150), dataDir: tmp })
  try {
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }

    const first = await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'first' }),
    })
    eq(first.status, 202, 'first message 202')

    // Quickly fire a 2nd while first is in flight
    await new Promise((r) => setTimeout(r, 30))
    const second = await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'second' }),
    })
    eq(second.status, 409, 'concurrent message 409')

    // Wait for first turn to complete
    await new Promise((r) => setTimeout(r, 250))
    // Now a follow-up should be accepted again
    const third = await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'third' }),
    })
    eq(third.status, 202, 'follow-up accepted after turn ends')
    await new Promise((r) => setTimeout(r, 250))
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testAbortInFlight(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: slowResponse('working...', 5_000), dataDir: tmp })
  try {
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }

    const ws = await connectWs(`${b.wsUrl}?session=${id}`)
    await collectMessages(ws, (m) => m.type === 'hello')
    await fetch(`${b.baseUrl}/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'long' }),
    })
    // Wait briefly so the loop is in the slow stream
    await new Promise((r) => setTimeout(r, 100))
    const ab = await fetch(`${b.baseUrl}/api/sessions/${id}/abort`, { method: 'POST' })
    eq(ab.status, 202, 'abort 202')
    const events = await collectMessages(
      ws,
      (m) => m.type === 'agent' && m.event?.type === 'terminal',
      3000,
    )
    const terminal = events.find((e) => e.type === 'agent' && e.event.type === 'terminal')
    eq(terminal?.event.reason.type, 'aborted', 'terminal reason aborted after abort')
    ws.close()
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function testInvalidClientCommand(): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), 'sgent-smoke-'))
  const b = await boot({ provider: simpleResponse('ok'), dataDir: tmp })
  try {
    const c = await fetch(`${b.baseUrl}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const { id } = (await c.json()) as { id: string }
    const ws = await connectWs(`${b.wsUrl}?session=${id}`)
    await collectMessages(ws, (m) => m.type === 'hello')

    ws.send('not-json')
    const errs = await collectMessages(ws, (m) => m.type === 'error', 1000)
    eq(errs[0].recoverable, true, 'malformed JSON -> recoverable error')

    ws.send(JSON.stringify({ type: 'unknown:command' }))
    const errs2 = await collectMessages(ws, (m) => m.type === 'error', 1000)
    eq(errs2[0].recoverable, true, 'unknown command -> recoverable error')

    // Ping/pong
    ws.send(JSON.stringify({ type: 'ping' }))
    const pongs = await collectMessages(ws, (m) => m.type === 'pong', 1000)
    eq(pongs[0].type, 'pong', 'ping → pong')

    ws.close()
  } finally {
    await b.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  console.log('Phase 12 smoke')
  const tests: Array<[string, () => Promise<void>]> = [
    ['health', testHealth],
    ['authNone', testAuthNone],
    ['authPassword', testAuthPassword],
    ['sessionsCrud', testSessionsCrud],
    ['wsLifecycle', testWsLifecycle],
    ['wsAuthRejected', testWsAuthRejected],
    ['ringBufferReplay', testRingBufferReplay],
    ['concurrentSendMessage', testConcurrentSendMessage],
    ['abortInFlight', testAbortInFlight],
    ['invalidClientCommand', testInvalidClientCommand],
  ]
  for (const [name, fn] of tests) {
    process.stdout.write(`\n[${name}] `)
    try {
      await fn()
    } catch (err) {
      failed++
      process.stdout.write(`\n✗ ${name} threw: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  }
  console.log(`\n\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n[smoke fatal]', err)
  process.exit(1)
})
