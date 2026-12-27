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

// Regression: preview ports were recorded in the agent loop's event stream,
// but tools emit preview events through ctx.emitEvent — so nothing was ever
// persisted and a backend restart left every preview without a Caddy route.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

function boot(dbPath: string, ctx: SandboxContext, routes: PreviewRouteRequest[]) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const caddy = {
    addRoute: async (r: PreviewRouteRequest) => (routes.push(r), true),
    removeRoute: async () => true,
  } as unknown as CaddyManager
  const mgr = new SessionManager({
    fanout: new SessionFanout(),
    orchestrator: new SandboxOrchestrator(),
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => Promise.resolve(ctx),
    caddy,
  })
  mgr.boot()
  return { mgr, sessions, close: () => db.close() }
}

async function untilIdle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const fakeCtx = (): SandboxContext => ({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })

describe('preview route replay across backend restarts', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-replay-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('persists live preview ports and re-registers their routes after a restart', async () => {
    const ctx1 = fakeCtx()
    const routes1: PreviewRouteRequest[] = []
    const b1 = boot(dbPath, ctx1, routes1)
    const { id } = await b1.mgr.create('replay test')
    await b1.mgr.sendMessage(id, 'start a dev server')
    await untilIdle(b1.mgr, id)

    // What start_dev_server does when ports open and close.
    const emit = ctx1.emitEvent!
    emit({ type: 'preview:available', sessionId: id, port: 3000, url: 'u' })
    emit({ type: 'preview:available', sessionId: id, port: 5173, url: 'u' })
    emit({ type: 'preview:unavailable', sessionId: id, port: 5173, reason: 'stopped' })
    await b1.mgr.previewsSettled(id)
    assert.deepEqual(routes1.map((r) => r.port), [3000, 5173])
    assert.deepEqual(b1.sessions.get(id)?.state.previewPorts, [3000])
    b1.close()

    // Restart: a fresh Caddy has no routes; the next message must replay them.
    const routes2: PreviewRouteRequest[] = []
    const b2 = boot(dbPath, fakeCtx(), routes2)
    await b2.mgr.sendMessage(id, 'still there?')
    await untilIdle(b2.mgr, id)
    assert.deepEqual(routes2.map((r) => [r.sessionId, r.port]), [[id, 3000]])
    b2.close()
  })
})
