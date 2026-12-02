// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type WebSocket from 'ws'
import {
  createFakeFsRegistry,
  openSgentDb,
  SandboxOrchestrator,
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
} from '@sgent/core'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression: a page load rendered GET /sessions/:id history, then subscribed
// with since=0 and rendered the replayed WS buffer on top — every turn since
// boot appeared twice. Mid-turn, GET also served the live message array, so
// the in-flight turn's tool calls were in both the history and the replay.
// The fix: GET serves a turn-boundary snapshot plus the eventId it covers.

type Step = ModelEvent[] | (() => Promise<ModelEvent[]>)

function scripted(steps: Step[]): LLMProvider {
  let call = 0
  return {
    defaultModel: 'scripted',
    async *stream(): AsyncIterable<ModelEvent> {
      const step = steps[call++] ?? [{ type: 'text_delta', delta: 'done' }]
      const events = typeof step === 'function' ? await step() : step
      yield* events
      yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
    },
  }
}

const listDir = (id: string): ModelEvent[] => [
  { type: 'tool_use_start', id, name: 'list_dir' },
  { type: 'tool_use_delta', id, jsonDelta: '{"path":"/"}' },
  { type: 'tool_use_stop', id },
]

function boot(dbPath: string, provider: LLMProvider) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const fanout = new SessionFanout()
  const mgr = new SessionManager({
    fanout,
    orchestrator: new SandboxOrchestrator(),
    provider,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () =>
      Promise.resolve<SandboxContext>({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }),
  })
  mgr.boot()
  return { mgr, fanout, close: () => db.close() }
}

/** What a page load receives over a since=0 subscription. */
function replay(fanout: SessionFanout, id: string): Array<{ type: string; eventId: number; event?: { type: string; delta?: string; id?: string } }> {
  const got: string[] = []
  const ws = { OPEN: 1, readyState: 1, send: (s: string) => got.push(s) } as unknown as WebSocket
  fanout.subscribe(id, ws, 0)
  fanout.unsubscribe(id, ws)
  return got.map((s) => JSON.parse(s))
}

/** Chat items as the page would render them: history, then replay past the cursor. */
function rendered(history: { role: string; content: Array<{ type: string; text?: unknown; id?: unknown }> }[], live: ReturnType<typeof replay>, cursor: number) {
  const items: string[] = []
  for (const m of history) {
    for (const b of m.content) {
      if (b.type === 'text') items.push(`${m.role}:${String(b.text)}`)
      if (b.type === 'tool_use') items.push(`tool:${String(b.id)}`)
    }
  }
  let text = ''
  for (const ev of live) {
    if (ev.eventId <= cursor || ev.type !== 'agent' || !ev.event) continue
    if (ev.event.type === 'text_delta') text += ev.event.delta
    if (ev.event.type === 'tool_call_start') items.push(`tool:${ev.event.id}`)
  }
  if (text) items.push(`streamed:${text}`)
  return items
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('session history vs WS replay', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-hist-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('after a completed turn, the whole buffer is covered by the history cursor', async () => {
    const b = boot(dbPath, scripted([listDir('t1'), [{ type: 'text_delta', delta: 'hello' }]]))
    const { id } = await b.mgr.create('done turn')
    await b.mgr.sendMessage(id, 'look around')
    await until(() => !b.mgr.isInFlight(id), 'turn end')

    const s = (await b.mgr.get(id))!
    assert.equal(s.historyEventId, b.fanout.lastEventId(id))
    const live = replay(b.fanout, id)
    assert.ok(live.length > 0, 'buffer still holds the turn')
    assert.ok(live.every((e) => e.eventId <= s.historyEventId))
    assert.deepEqual(rendered(s.messages, live, s.historyEventId), ['user:look around', 'tool:t1', 'assistant:hello'])
    b.close()
  })

  it('mid-turn, history stops at the user message and the replay carries the in-flight turn once', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const b = boot(dbPath, scripted([
      [{ type: 'text_delta', delta: 'first' }],
      listDir('t2'),
      async () => (await gate, [{ type: 'text_delta', delta: 'second' }]),
    ]))
    const { id } = await b.mgr.create('in flight')
    await b.mgr.sendMessage(id, 'one')
    await until(() => !b.mgr.isInFlight(id), 'turn 1 end')
    await b.mgr.sendMessage(id, 'two')
    // Wait until the tool round-trip is done: the live array now holds the
    // assistant tool_use and its tool_result, the LLM call is blocked.
    await until(() => replay(b.fanout, id).some((e) => e.event?.type === 'tool_call_result'), 'tool result')

    const mid = (await b.mgr.get(id))!
    assert.deepEqual(mid.messages.map((m) => m.role), ['user', 'assistant', 'user'], 'turn-1 + user "two" only')
    assert.deepEqual(rendered(mid.messages, replay(b.fanout, id), mid.historyEventId), ['user:one', 'assistant:first', 'user:two', 'tool:t2'])

    release()
    await until(() => !b.mgr.isInFlight(id), 'turn 2 end')
    const end = (await b.mgr.get(id))!
    assert.equal(end.historyEventId, b.fanout.lastEventId(id))
    assert.deepEqual(rendered(end.messages, replay(b.fanout, id), end.historyEventId), ['user:one', 'assistant:first', 'user:two', 'tool:t2', 'assistant:second'])
    b.close()
  })

  it('events published after the snapshot (e.g. a preview between turns) stay replayable', async () => {
    const b = boot(dbPath, scripted([[{ type: 'text_delta', delta: 'hi' }]]))
    const { id } = await b.mgr.create('later')
    await b.mgr.sendMessage(id, 'go')
    await until(() => !b.mgr.isInFlight(id), 'turn end')
    const s = (await b.mgr.get(id))!
    const later = b.fanout.publish(id, { type: 'agent', event: { type: 'preview:unavailable', sessionId: id, port: 3000, reason: 'crashed' } })
    assert.ok(later > s.historyEventId)
    b.close()
  })

  it('a session hydrated after a restart starts with an empty buffer and cursor 0', async () => {
    const b1 = boot(dbPath, scripted([[{ type: 'text_delta', delta: 'persisted' }]]))
    const { id } = await b1.mgr.create('restart')
    await b1.mgr.sendMessage(id, 'go')
    await until(() => !b1.mgr.isInFlight(id), 'turn end')
    b1.close()

    const b2 = boot(dbPath, scripted([]))
    const s = (await b2.mgr.get(id))!
    assert.equal(s.historyEventId, 0)
    assert.deepEqual(rendered(s.messages, replay(b2.fanout, id), s.historyEventId), ['user:go', 'assistant:persisted'])
    b2.close()
  })
})
