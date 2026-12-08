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
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
} from '@sgent/core'
import { sessionsRoutes } from '../../routes/sessions.js'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Clear chat: the conversation goes (stored and in the agent's context), the
// session itself — files, sandbox, title — stays.

let gate: Promise<void> = Promise.resolve()
const replies: string[] = []
const provider: LLMProvider = {
  defaultModel: 'scripted',
  async *stream({ messages }): AsyncIterable<ModelEvent> {
    await gate
    // Echo how much context the model was given, so tests can see it shrink.
    replies.push(`saw ${messages.length}`)
    yield { type: 'text_delta', delta: `reply (saw ${messages.length})` }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

function boot(dbPath: string) {
  const opened = openSgentDb(dbPath)
  const fanout = new SessionFanout()
  const ctx: SandboxContext = { type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }
  const mgr = new SessionManager({
    fanout,
    orchestrator: new SandboxOrchestrator({ instanceId: 'test' }),
    provider,
    registry: createFakeFsRegistry(),
    persistence: { db: opened.db, projects: opened.projects, sessions: opened.sessions, messages: opened.messages, rules: opened.rules },
    ctxFactory: () => Promise.resolve(ctx),
  })
  mgr.boot()
  const api = sessionsRoutes(mgr)
  return { mgr, fanout, opened, api, ctx, close: () => opened.db.close() }
}

async function idle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('clear chat', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-clear-'))
    dbPath = join(dir, 'sgent.db')
    gate = Promise.resolve()
    replies.length = 0
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('forgets the conversation, keeps the session, and the next turn starts fresh', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('keep my title')
    b.ctx.fakeFs!.set('/workspace/index.html', '<h1>kept</h1>')
    await b.mgr.sendMessage(id, 'first')
    await idle(b.mgr, id)
    await b.mgr.sendMessage(id, 'second')
    await idle(b.mgr, id)
    assert.ok(b.opened.messages.countForSession(id) >= 4)

    const res = await b.api.request(`/${id}/clear`, { method: 'POST' })
    assert.equal(res.status, 200)

    const detail = (await b.mgr.get(id))!
    assert.deepEqual(detail.messages, [])
    assert.equal(detail.title, 'keep my title')
    assert.equal(b.opened.messages.countForSession(id), 0)
    // A page loading now must not replay the old turns from the WS buffer.
    assert.equal(detail.historyEventId, b.fanout.lastEventId(id))
    assert.equal(b.ctx.fakeFs!.get('/workspace/index.html'), '<h1>kept</h1>')

    await b.mgr.sendMessage(id, 'after clear')
    await idle(b.mgr, id)
    assert.equal(replies.at(-1), 'saw 1') // only the new message reached the model
    b.close()

    // After a restart only the post-clear conversation comes back.
    const b2 = boot(dbPath)
    const again = (await b2.mgr.get(id))!
    assert.equal(again.messages.length, 2)
    assert.equal(again.title, 'keep my title')
    b2.close()
  })

  it('tells open pages', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('x')
    const seen: string[] = []
    const ws = { OPEN: 1, readyState: 1, send: (raw: string) => { seen.push((JSON.parse(raw) as { type: string }).type) } }
    b.fanout.subscribe(id, ws as never, undefined)
    await b.mgr.clearChat(id)
    assert.ok(seen.includes('session:cleared'))
    b.close()
  })

  it('is refused while a turn runs, and 404s for an unknown session', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('busy')
    let release!: () => void
    gate = new Promise((r) => { release = r })
    await b.mgr.sendMessage(id, 'slow')
    assert.equal((await b.api.request(`/${id}/clear`, { method: 'POST' })).status, 409)
    release()
    await idle(b.mgr, id)
    assert.equal((await b.api.request(`/${id}/clear`, { method: 'POST' })).status, 200)
    assert.equal((await b.api.request('/00000000-0000-4000-8000-000000000000/clear', { method: 'POST' })).status, 404)
    b.close()
  })
})
