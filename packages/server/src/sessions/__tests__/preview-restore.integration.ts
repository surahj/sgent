// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  createFakeFsRegistry,
  openSgentDb,
  previewUrl,
  SandboxOrchestrator,
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
  type SandboxRpcClient,
} from '@sgent/core'
import type { CaddyManager, PreviewRouteRequest } from '../../caddy/manager.js'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression: after a backend restart, dev servers kept running in their
// preserved containers, but the fresh Caddy had no routes and the fresh WS
// buffer had no preview:available — the preview pane stayed empty (and the
// URL dead) until the user sent another message.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

const fakeCtx = (): SandboxContext => ({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })

/** A sandbox ctx whose in-container port probe succeeds only for `listening`. */
function rpcCtx(listening: number[], probes: string[]): SandboxContext {
  const rpcClient: SandboxRpcClient = {
    call: async <T>(_tool: string, input: unknown) => {
      const command = (input as { command: string }).command
      probes.push(command)
      const port = Number(/\/(\d+)\)/.exec(command)?.[1])
      return { ok: true, value: { exitCode: listening.includes(port) ? 0 : 1 } as T }
    },
    onPtyEvent: () => () => {},
    close: () => {},
  }
  return { type: 'sandbox-rpc', rpcClient, abortSignal: new AbortController().signal }
}

function boot(dbPath: string, surviving: () => SandboxContext | null, docker?: { volumes: string[] }) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const routes: PreviewRouteRequest[] = []
  const caddy = {
    addRoute: async (r: PreviewRouteRequest) => (routes.push(r), true),
    removeRoute: async () => true,
    removeSession: async () => 0,
  } as unknown as CaddyManager
  const fanout = new SessionFanout()
  const published: unknown[] = []
  const publish = fanout.publish.bind(fanout)
  fanout.publish = (sid, ev) => (published.push(ev), publish(sid, ev))
  // With `docker`, the orchestrator sees the session DB and these workspace volumes.
  const orchestrator = docker
    ? new SandboxOrchestrator({
        sessionRepo: sessions,
        instanceId: 'test',
        docker: {
          getVolume: (name: string) => ({
            inspect: async () => {
              if (!docker.volumes.includes(name)) throw new Error('(HTTP code 404) no such volume')
              return { Name: name }
            },
          }),
        } as never,
      })
    : new SandboxOrchestrator()
  let lookups = 0
  orchestrator.reconnectExisting = async () => (lookups++, surviving())
  let factoryCalls = 0
  const mgr = new SessionManager({
    fanout,
    orchestrator,
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => (factoryCalls++, Promise.resolve(fakeCtx())),
    caddy,
  })
  mgr.boot()
  const previews = () =>
    published
      .map((p) => (p as { event?: { type: string; port: number; url: string } }).event)
      .filter((e) => e?.type.startsWith('preview:'))
      .map((e) => [e!.type, e!.port, e!.url])
  return {
    mgr, sessions, routes, previews,
    lookups: () => lookups,
    factoryCalls: () => factoryCalls,
    close: () => db.close(),
  }
}

async function untilIdle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** First boot: a turn, then start_dev_server reports the given ports. */
async function withPreviews(dbPath: string, ports: number[]): Promise<string> {
  const b = boot(dbPath, () => null)
  const { id } = await b.mgr.create('restore')
  const ctx = fakeCtx()
  ;(b.mgr as unknown as { opts: { ctxFactory: () => Promise<SandboxContext> } }).opts.ctxFactory = () => Promise.resolve(ctx)
  await b.mgr.sendMessage(id, 'start servers')
  await untilIdle(b.mgr, id)
  for (const port of ports) ctx.emitEvent!({ type: 'preview:available', sessionId: id, port, url: 'old' })
  b.close()
  return id
}

describe('preview restore after a backend restart', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-restore-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('re-registers routes and republishes previews for a surviving container', async () => {
    const id = await withPreviews(dbPath, [3000])
    const b = boot(dbPath, fakeCtx)
    await b.mgr.restorePreviews()

    assert.deepEqual(b.routes.map((r) => [r.sessionId, r.port]), [[id, 3000]])
    assert.deepEqual(b.previews(), [['preview:available', 3000, previewUrl(id, 3000)]])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [3000])

    // The reattached container is the session's ctx: the next message uses
    // it rather than ensuring another, and doesn't re-add the route.
    await b.mgr.sendMessage(id, 'still there?')
    await untilIdle(b.mgr, id)
    assert.equal(b.factoryCalls(), 0)
    assert.equal(b.routes.length, 1)
    b.close()
  })

  it('drops ports whose dev server died while the backend was down', async () => {
    const id = await withPreviews(dbPath, [3000, 5173])
    const probes: string[] = []
    const b = boot(dbPath, () => rpcCtx([3000], probes))
    await b.mgr.restorePreviews()

    assert.equal(probes.length, 2)
    assert.deepEqual(b.routes.map((r) => r.port), [3000])
    assert.deepEqual(b.previews(), [['preview:available', 3000, previewUrl(id, 3000)]])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [3000])
    b.close()
  })

  it('clears saved ports when the container did not survive, without starting one', async () => {
    const id = await withPreviews(dbPath, [3000])
    const b = boot(dbPath, () => null)
    await b.mgr.restorePreviews()

    assert.equal(b.lookups(), 1)
    assert.equal(b.factoryCalls(), 0)
    assert.deepEqual(b.routes, [])
    assert.deepEqual(b.previews(), [])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [])
    b.close()
  })

  // v1.0 phase 29: `make down` (or a Docker restart) removes containers but
  // keeps workspace volumes. Those sessions are asleep, not wiped: the next
  // visit must wake them and restart their dev servers.
  const dev = { name: 'web', command: 'npx next dev -p 3000', port: 3000, pid: 7, ptyId: 'pty-1', livePort: 3000 }
  async function withDevServer(): Promise<string> {
    const id = await withPreviews(dbPath, [3000])
    const b0 = boot(dbPath, () => null)
    b0.sessions.updateState(id, { ...b0.sessions.get(id)!.state, devServers: [dev] })
    b0.close()
    return id
  }

  it('container gone, volume kept: the session goes to sleep with its dev servers recorded', async () => {
    const id = await withDevServer()
    const b = boot(dbPath, () => null, { volumes: [`sgent-ws-${id}`] })
    await b.mgr.restorePreviews()

    const row = b.sessions.get(id)!
    assert.equal(row.status, 'hibernated')
    assert.deepEqual(row.state.devServers, [dev]) // the wake restarts these
    assert.deepEqual(row.state.previewPorts, [])
    assert.deepEqual(b.routes, [])
    assert.deepEqual(b.previews(), [['preview:unavailable', 3000, undefined]])
    assert.equal(b.factoryCalls(), 0) // nothing started until someone visits
    b.close()
  })

  it('container and volume both gone: records cleared, status unchanged, as before', async () => {
    const id = await withDevServer()
    const b = boot(dbPath, () => null, { volumes: [] })
    await b.mgr.restorePreviews()

    const row = b.sessions.get(id)!
    assert.notEqual(row.status, 'hibernated')
    assert.deepEqual(row.state.devServers, [])
    assert.deepEqual(row.state.previewPorts, [])
    b.close()
  })

  it('skips hibernated sessions and sessions with no saved previews', async () => {
    const hibernated = await withPreviews(dbPath, [3000])
    const b0 = boot(dbPath, () => null)
    b0.sessions.setStatus(hibernated, 'hibernated')
    await b0.mgr.create('no previews')
    b0.close()

    const b = boot(dbPath, fakeCtx)
    await b.mgr.restorePreviews()
    assert.equal(b.lookups(), 0)
    assert.deepEqual(b.routes, [])
    b.close()
  })

  it('leaves a session alone once a message has attached its container', async () => {
    const id = await withPreviews(dbPath, [3000])
    const b = boot(dbPath, fakeCtx)
    await b.mgr.sendMessage(id, 'first')
    await untilIdle(b.mgr, id)
    const routesBefore = b.routes.length
    await b.mgr.restorePreviews()
    assert.equal(b.lookups(), 0)
    assert.equal(b.routes.length, routesBefore)
    b.close()
  })
})
