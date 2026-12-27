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

// v1.0 phase 34 (acceptance, bug D): preview:available reached the browser
// before Caddy had the route (the event was published first, the route put
// asynchronously), so the pane loaded "No preview is running here" and stayed
// on it. Now the route goes first, and preview events keep their order.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

/** A Caddy whose addRoute finishes only when the test says so. */
function slowCaddy(log: string[]) {
  const pending: Array<() => void> = []
  const caddy = {
    addRoute: (r: PreviewRouteRequest) => new Promise<boolean>((resolve) => {
      log.push(`route:start ${r.port}`)
      pending.push(() => { log.push(`route:done ${r.port}`); resolve(true) })
    }),
    removeRoute: async (_id: string, port: number) => { log.push(`route:removed ${port}`); return true },
    removeSession: async () => true,
  } as unknown as CaddyManager
  return { caddy, finishNext: () => pending.shift()?.(), pending }
}

function boot(dbPath: string, ctx: SandboxContext, caddy: CaddyManager, log: string[]) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const fanout = new SessionFanout()
  const publish = fanout.publish.bind(fanout)
  fanout.publish = ((id: string, ev: { type: string; event?: { type: string; port?: number } }) => {
    if (ev.event?.type?.startsWith('preview:')) log.push(`publish ${ev.event.type} ${ev.event.port}`)
    return publish(id, ev as never)
  }) as typeof fanout.publish
  const mgr = new SessionManager({
    fanout,
    orchestrator: new SandboxOrchestrator(),
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => Promise.resolve(ctx),
    caddy,
  })
  mgr.boot()
  return { mgr, close: () => db.close() }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

describe('preview events wait for their Caddy route', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sgent-order-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  async function started() {
    const log: string[] = []
    const ctx: SandboxContext = { type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }
    const slow = slowCaddy(log)
    const b = boot(join(dir, 'sgent.db'), ctx, slow.caddy, log)
    const { id } = await b.mgr.create('order')
    await b.mgr.sendMessage(id, 'go')
    while (b.mgr.isInFlight(id)) await tick()
    return { ...b, ...slow, id, emit: ctx.emitEvent!, log }
  }

  it('publishes preview:available only once the route is in', async () => {
    const t = await started()
    t.emit({ type: 'preview:available', sessionId: t.id, port: 3000, url: 'u' })
    await tick()
    assert.deepEqual(t.log, ['route:start 3000'], 'nothing published while the route is pending')
    t.finishNext()
    await t.mgr.previewsSettled(t.id)
    assert.deepEqual(t.log, ['route:start 3000', 'route:done 3000', 'publish preview:available 3000'])
    t.close()
  })

  it('an unavailable right after an available does not overtake it', async () => {
    const t = await started()
    t.emit({ type: 'preview:available', sessionId: t.id, port: 3000, url: 'u' })
    t.emit({ type: 'preview:unavailable', sessionId: t.id, port: 3000, reason: 'crashed' })
    await tick()
    t.finishNext()
    await t.mgr.previewsSettled(t.id)
    assert.deepEqual(t.log.filter((l) => l.startsWith('publish')), [
      'publish preview:available 3000',
      'publish preview:unavailable 3000',
    ])
    t.close()
  })

  it('still announces the preview if Caddy never answers', async () => {
    const t = await started()
    t.emit({ type: 'preview:available', sessionId: t.id, port: 3000, url: 'u' })
    // Not finished: the 5 s cap lets the event through without the route.
    await t.mgr.previewsSettled(t.id)
    assert.ok(t.log.includes('publish preview:available 3000'))
    t.close()
  })
})
