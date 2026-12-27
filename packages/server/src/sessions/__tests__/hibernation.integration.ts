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
import type { CaddyManager, PreviewRouteRequest } from '../../caddy/manager.js'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression: hibernation killed the container but only the orchestrator
// forgot it. SessionManager kept the dead ctx (closed RPC client), Caddy kept
// a route to the old host port, and the UI — via WS replay — kept showing
// the preview URL, which loaded as a blank 502.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

const fakeCtx = (): SandboxContext => ({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })

function boot(dbPath: string) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const routes: PreviewRouteRequest[] = []
  const removedSessions: string[] = []
  const caddy = {
    addRoute: async (r: PreviewRouteRequest) => (routes.push(r), true),
    removeRoute: async () => true,
    removeSession: async (id: string) => (removedSessions.push(id), 0),
  } as unknown as CaddyManager
  const fanout = new SessionFanout()
  const published: Array<{ sid: string; ev: unknown }> = []
  const publish = fanout.publish.bind(fanout)
  fanout.publish = (sid, ev) => (published.push({ sid, ev }), publish(sid, ev))
  const ctxs: SandboxContext[] = []
  const orchestrator = new SandboxOrchestrator()
  const mgr = new SessionManager({
    fanout,
    orchestrator,
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => {
      const c = fakeCtx()
      ctxs.push(c)
      return Promise.resolve(c)
    },
    caddy,
  })
  mgr.boot()
  const unavailable = () =>
    published
      .map((p) => (p.ev as { event?: { type: string; port: number; reason: string } }).event)
      .filter((e) => e?.type === 'preview:unavailable')
      .map((e) => [e!.port, e!.reason])
  return { mgr, orchestrator, sessions, routes, removedSessions, ctxs, unavailable, close: () => db.close() }
}

async function untilIdle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('hibernation propagates to SessionManager', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-hib-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('withdraws the preview, drops routes and the dead ctx, and re-ensures on the next message', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('hibernate me')
    await b.mgr.sendMessage(id, 'start a dev server')
    await untilIdle(b.mgr, id)
    b.ctxs[0]!.emitEvent!({ type: 'preview:available', sessionId: id, port: 3000, url: 'u' })
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [3000])

    b.orchestrator.notifyHibernated(id)

    await b.mgr.previewsSettled(id)

    assert.deepEqual(b.unavailable(), [[3000, 'hibernated']])
    assert.deepEqual(b.removedSessions, [id])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [])

    // Next message must get a fresh container, and must not replay the
    // dead route (the restored container has new host ports, no server).
    await b.mgr.sendMessage(id, 'are you there?')
    await untilIdle(b.mgr, id)
    assert.equal(b.ctxs.length, 2, 'a fresh ctx was ensured after hibernation')
    assert.deepEqual(b.routes.map((r) => r.port), [3000], 'no stale route replayed')
    b.close()
  })

  it('clears persisted preview ports for a session not hydrated since boot', async () => {
    const b1 = boot(dbPath)
    const { id } = await b1.mgr.create('cold')
    await b1.mgr.sendMessage(id, 'go')
    await untilIdle(b1.mgr, id)
    b1.ctxs[0]!.emitEvent!({ type: 'preview:available', sessionId: id, port: 3000, url: 'u' })
    b1.close()

    // Backend restart; only the file tree touched the container (no hydrate).
    const b2 = boot(dbPath)
    b2.orchestrator.notifyHibernated(id)
    await b2.mgr.previewsSettled(id)
    assert.deepEqual(b2.unavailable(), [[3000, 'hibernated']])
    assert.deepEqual(b2.sessions.get(id)?.state.previewPorts, [])
    b2.close()
  })

  it('a hibernation with no previews publishes nothing but still clears routes', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('quiet')
    b.orchestrator.notifyHibernated(id)
    await b.mgr.previewsSettled(id)
    assert.deepEqual(b.unavailable(), [])
    assert.deepEqual(b.removedSessions, [id])
    b.close()
  })

  it('ignores hibernations of unknown sessions', () => {
    const b = boot(dbPath)
    assert.doesNotThrow(() => b.orchestrator.notifyHibernated('nope'))
    assert.deepEqual(b.unavailable(), [])
    b.close()
  })
})
