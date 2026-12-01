// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  createFakeFsRegistry,
  openSgentDb,
  SandboxOrchestrator,
  type CallModelOptions,
  type LLMProvider,
  type Message,
  type ModelEvent,
  type SandboxContext,
} from '@sgent/core'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression: persisted rows used a per-batch ord counter that restarted at 0,
// so a follow-up user message collided with the previous turn's first row on
// (turn, ord). Hydration (ORDER BY turn, ord) then split tool_use blocks from
// their tool_results and the provider rejected the history with a 400.

const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 }
const text = (t: string): ModelEvent[] => [{ type: 'text_delta', delta: t }, { type: 'message_stop', usage }]
const listDirCall = (id: string): ModelEvent[] => [
  { type: 'tool_use_start', id, name: 'list_dir' },
  { type: 'tool_use_delta', id, jsonDelta: '{"path":"/"}' },
  { type: 'tool_use_stop', id },
  { type: 'message_stop', usage },
]

/** Replays scripted responses in order and records the history each call saw. */
class ScriptedProvider implements LLMProvider {
  readonly defaultModel = 'scripted'
  readonly seen: Message[][] = []
  constructor(private readonly script: ModelEvent[][]) {}
  async *stream(opts: CallModelOptions): AsyncIterable<ModelEvent> {
    this.seen.push(structuredClone(opts.messages))
    yield* this.script.shift() ?? text('(script exhausted)')
  }
}

function fakeCtx(): Promise<SandboxContext> {
  return Promise.resolve({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })
}

function boot(dbPath: string, provider: LLMProvider) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const mgr = new SessionManager({
    fanout: new SessionFanout(),
    orchestrator: new SandboxOrchestrator(),
    provider,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: fakeCtx,
  })
  mgr.boot()
  return { mgr, messages, close: () => db.close() }
}

async function untilIdle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Every assistant tool_use must be answered by a tool_result in the very next message. */
function danglingToolUses(history: Message[]): string[] {
  const dangling: string[] = []
  history.forEach((m, i) => {
    if (m.role !== 'assistant') return
    const answered = new Set(
      (history[i + 1]?.content ?? []).flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : [])),
    )
    for (const b of m.content) if (b.type === 'tool_use' && !answered.has(b.id)) dangling.push(b.id)
  })
  return dangling
}

function duplicateKeys(rows: { turn: number; ord: number }[]): string[] {
  const keys = rows.map((r) => `${r.turn}:${r.ord}`)
  return keys.filter((k, i) => keys.indexOf(k) !== i)
}

describe('SessionManager message persistence order', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-order-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps (turn, ord) unique and tool pairs adjacent across follow-ups and restarts', async () => {
    // Boot 1: a turn with a real tool call, then an in-process follow-up — the
    // exact sequence that produced colliding rows.
    const p1 = new ScriptedProvider([listDirCall('call_1'), text('listed it'), text('second answer')])
    const b1 = boot(dbPath, p1)
    const { id } = await b1.mgr.create('order test')

    await b1.mgr.sendMessage(id, 'first prompt')
    await untilIdle(b1.mgr, id)
    await b1.mgr.sendMessage(id, 'follow up')
    await untilIdle(b1.mgr, id)

    const rows = b1.messages.listForSession(id)
    assert.deepEqual(duplicateKeys(rows), [])
    assert.deepEqual(
      rows.map((r) => r.role),
      ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant'],
    )
    assert.deepEqual(rows[4]?.content, [{ type: 'text', text: 'follow up' }])
    b1.close()

    // Boot 2: hydrate from disk and send again. The provider must receive the
    // history in its original order, with the tool pair intact.
    const p2 = new ScriptedProvider([text('after restart')])
    const b2 = boot(dbPath, p2)
    await b2.mgr.sendMessage(id, 'third prompt')
    await untilIdle(b2.mgr, id)

    const sent = p2.seen[0] ?? []
    assert.deepEqual(danglingToolUses(sent), [])
    assert.deepEqual(
      sent.map((m) => m.role),
      ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user'],
    )
    assert.deepEqual(sent.at(-1)?.content, [{ type: 'text', text: 'third prompt' }])

    const after = b2.messages.listForSession(id)
    assert.deepEqual(duplicateKeys(after), [])
    assert.equal(after.length, 8)
    b2.close()
  })
})
