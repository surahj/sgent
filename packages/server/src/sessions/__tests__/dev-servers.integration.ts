// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  abortProcessTool,
  createFakeFsRegistry,
  openSgentDb,
  SandboxOrchestrator,
  startDevServerTool,
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
  type SandboxPtyEvent,
  type SandboxRpcClient,
} from '@sgent/core'
import type { CaddyManager, PreviewRouteRequest } from '../../caddy/manager.js'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression: the process registry lived only in memory. After a backend
// restart the agent couldn't stop a still-running server by name (and a new
// start hit "port in use"), its crashes went unwatched; after a hibernation
// restore nothing was restarted at all.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

/** A scripted sandbox: start_dev_server spawns `<prefix>-pty-N`, run_command probes answer `alive`. */
function sandbox(prefix: string, opts: { alive?: boolean; startFails?: boolean; latencyMs?: number } = {}) {
  const calls: Array<{ tool: string; input: Record<string, unknown> }> = []
  const handlers = new Set<(ev: SandboxPtyEvent) => void>()
  let n = 0
  const rpcClient: SandboxRpcClient = {
    call: async <T>(tool: string, input: unknown) => {
      calls.push({ tool, input: input as Record<string, unknown> })
      if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs))
      if (tool === 'start_dev_server') {
        if (opts.startFails) return { ok: false, error: 'spawn failed' }
        n++
        return { ok: true, value: { ptyId: `${prefix}-pty-${n}`, pid: 100 + n } as T }
      }
      if (tool === 'run_command') {
        // `alive` answers the adoption probe (kill -0 <old pid>); a freshly
        // started server's port probe always succeeds.
        const adopting = String((input as { command?: string }).command).includes('kill -0')
        return { ok: true, value: { exitCode: adopting && opts.alive === false ? 1 : 0 } as T }
      }
      if (tool === 'abort_process') return { ok: true, value: { killed: true } as T }
      return { ok: false, error: `unexpected ${tool}` }
    },
    onPtyEvent: (cb) => (handlers.add(cb), () => handlers.delete(cb)),
    close: () => {},
  }
  const ctx: SandboxContext = { type: 'sandbox-rpc', rpcClient, abortSignal: new AbortController().signal }
  return {
    ctx,
    calls: (tool: string) => calls.filter((c) => c.tool === tool).map((c) => c.input),
    exit: (ptyId: string) => { for (const h of [...handlers]) h({ kind: 'pty:exit', ptyId, exitCode: 1, signal: null }) },
  }
}

function boot(dbPath: string, opts: { surviving?: SandboxContext | null; fresh?: () => SandboxContext } = {}) {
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
  const orchestrator = new SandboxOrchestrator()
  orchestrator.reconnectExisting = async () => opts.surviving ?? null
  const mgr = new SessionManager({
    fanout,
    orchestrator,
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => Promise.resolve((opts.fresh ?? (() => sandbox('unused').ctx))()),
    caddy,
  })
  mgr.boot()
  const previews = () =>
    published
      .map((p) => (p as { event?: { type: string; port: number; reason?: string } }).event)
      .filter((e) => e?.type.startsWith('preview:'))
      .map((e) => (e!.type === 'preview:available' ? ['available', e!.port] : ['unavailable', e!.port, e!.reason]))
  const servers = (id: string) => sessions.get(id)?.state.devServers ?? []
  return { mgr, orchestrator, sessions, routes, previews, servers, close: () => db.close() }
}

async function untilIdle(mgr: SessionManager, id: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
}

// Restarts include an async port probe (an RPC round-trip or two).
const settle = () => new Promise((r) => setTimeout(r, 60))
const WEB = { name: 'web', command: 'python3 -m http.server 3000', port: 3000 }

/** First boot: a session whose agent started WEB. */
async function withServer(dbPath: string): Promise<{ id: string }> {
  const sb = sandbox('first')
  const b = boot(dbPath, { fresh: () => sb.ctx })
  const { id } = await b.mgr.create('dev servers')
  await b.mgr.sendMessage(id, 'start it')
  await untilIdle(b.mgr, id)
  const res = await startDevServerTool.call(WEB, sb.ctx)
  assert.equal(res.ok, true)
  b.close()
  return { id }
}

describe('dev servers across restarts and restores', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-devsrv-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('records a running server and forgets it once stopped', async () => {
    const sb = sandbox('a')
    const b = boot(dbPath, { fresh: () => sb.ctx })
    const { id } = await b.mgr.create('record')
    await b.mgr.sendMessage(id, 'go')
    await untilIdle(b.mgr, id)
    await startDevServerTool.call({ ...WEB, cwd: '/workspace/site' }, sb.ctx)
    assert.deepEqual(b.servers(id), [
      { name: 'web', command: WEB.command, cwd: '/workspace/site', port: 3000, pid: 101, ptyId: 'a-pty-1', livePort: 3000 },
    ])
    await abortProcessTool.call({ name: 'web' }, sb.ctx)
    assert.deepEqual(b.servers(id), [])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [])
    b.close()
  })

  it('a crash restart updates the record to the new instance', async () => {
    const sb = sandbox('a')
    const b = boot(dbPath, { fresh: () => sb.ctx })
    const { id } = await b.mgr.create('crash')
    await b.mgr.sendMessage(id, 'go')
    await untilIdle(b.mgr, id)
    await startDevServerTool.call(WEB, sb.ctx)
    sb.exit('a-pty-1')
    await settle()
    assert.deepEqual(b.servers(id).map((d) => [d.pid, d.ptyId]), [[102, 'a-pty-2']])
    b.close()
  })

  it('after a backend restart, adopts a live server: stoppable by name, crashes restarted', async () => {
    const { id } = await withServer(dbPath)
    const sb = sandbox('second', { alive: true })
    const b = boot(dbPath, { surviving: sb.ctx })
    await b.mgr.restorePreviews()

    assert.equal(sb.calls('start_dev_server').length, 0, 'adopted, not restarted')
    assert.match(String(sb.calls('run_command')[0]?.command), /kill -0 101 .*\/dev\/tcp\/127\.0\.0\.1\/3000/)
    assert.deepEqual(b.previews(), [['available', 3000]])
    assert.deepEqual(b.routes.map((r) => r.port), [3000])

    // Crash handler resumed on the new connection.
    sb.exit('first-pty-1')
    await settle()
    assert.equal(sb.calls('start_dev_server').length, 1)
    assert.deepEqual(b.servers(id).map((d) => d.ptyId), ['second-pty-1'])

    // And the agent can stop it by name.
    const stop = await abortProcessTool.call({ name: 'web' }, sb.ctx)
    assert.equal(stop.ok, true)
    assert.deepEqual(sb.calls('abort_process'), [{ pid: 101, ptyId: 'second-pty-1' }])
    assert.deepEqual(b.servers(id), [])
    b.close()
  })

  it('after a backend restart, starts a server that died while the backend was down', async () => {
    const { id } = await withServer(dbPath)
    const sb = sandbox('second', { alive: false })
    const b = boot(dbPath, { surviving: sb.ctx })
    await b.mgr.restorePreviews()

    assert.deepEqual(sb.calls('start_dev_server'), [{ name: 'web', command: WEB.command, cwd: '/workspace' }])
    assert.deepEqual(b.servers(id).map((d) => [d.pid, d.ptyId]), [[101, 'second-pty-1']])
    assert.deepEqual(b.previews(), [['available', 3000]])
    b.close()
  })

  it('drops a server that cannot be started again and withdraws its preview', async () => {
    const { id } = await withServer(dbPath)
    const warn = console.warn
    console.warn = () => {}
    try {
      const b = boot(dbPath, { surviving: sandbox('second', { alive: false, startFails: true }).ctx })
      await b.mgr.restorePreviews()
      assert.deepEqual(b.servers(id), [])
      assert.deepEqual(b.previews(), [['unavailable', 3000, 'crashed']])
      assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [])
      b.close()
    } finally {
      console.warn = warn
    }
  })

  it('forgets servers whose container did not survive', async () => {
    const { id } = await withServer(dbPath)
    const b = boot(dbPath, { surviving: null })
    await b.mgr.restorePreviews()
    assert.deepEqual(b.servers(id), [])
    assert.deepEqual(b.sessions.get(id)?.state.previewPorts, [])
    b.close()
  })

  it('a message whose own ensureContainer restores the session restarts servers once', async () => {
    const first = sandbox('first')
    let next: SandboxContext = first.ctx
    let restoreOnEnsure: string | null = null
    const b = boot(dbPath, { fresh: () => next })
    // What orchestrator.ensureContainer does for a hibernated session: fire
    // the restore listeners, then resolve with the same ctx.
    const orch = b.orchestrator as unknown as { notifyRestored(id: string, ctx: SandboxContext): void }
    ;(b.mgr as unknown as { opts: { ctxFactory: (id: string) => Promise<SandboxContext> } }).opts.ctxFactory = (id) => {
      if (restoreOnEnsure === id) orch.notifyRestored(id, next)
      return Promise.resolve(next)
    }
    const { id } = await b.mgr.create('race')
    await b.mgr.sendMessage(id, 'go')
    await untilIdle(b.mgr, id)
    await startDevServerTool.call(WEB, first.ctx)
    b.orchestrator.notifyHibernated(id)

    // A real RPC round-trip: the restore's start_dev_server hasn't registered
    // the server by the time sendMessage resumes.
    const restored = sandbox('restored', { alive: true, latencyMs: 5 })
    next = restored.ctx
    restoreOnEnsure = id
    await b.mgr.sendMessage(id, 'wake up')
    await untilIdle(b.mgr, id)
    await settle()
    assert.equal(restored.calls('run_command').filter((c) => String(c.command).includes('kill -0')).length, 0, 'no adoption probe on a restored container')
    assert.equal(restored.calls('start_dev_server').length, 1)
    b.close()
  })

  it('restarts recorded servers when a hibernated session is restored', async () => {
    const first = sandbox('first')
    const b = boot(dbPath, { fresh: () => first.ctx })
    const { id } = await b.mgr.create('hibernate')
    await b.mgr.sendMessage(id, 'go')
    await untilIdle(b.mgr, id)
    await startDevServerTool.call(WEB, first.ctx)

    b.orchestrator.notifyHibernated(id)
    assert.deepEqual(b.servers(id).map((d) => d.name), ['web'], 'kept for the restore')

    const restored = sandbox('restored')
    ;(b.orchestrator as unknown as { notifyRestored(id: string, ctx: SandboxContext): void }).notifyRestored(id, restored.ctx)
    await settle()
    assert.equal(restored.calls('run_command').filter((c) => String(c.command).includes('kill -0')).length, 0, 'a new container: no adoption probe')
    assert.deepEqual(restored.calls('start_dev_server').map((c) => c.name), ['web'])
    assert.deepEqual(b.previews().slice(-2), [['unavailable', 3000, 'hibernated'], ['available', 3000]])

    // The registry was replaced, so crash counts start over: two crashes in
    // a row still restart (the old registry had already counted one).
    restored.exit('restored-pty-1')
    await settle()
    restored.exit('restored-pty-2')
    await settle()
    assert.equal(restored.calls('start_dev_server').length, 3)

    // The next message reuses the restored ctx instead of adopting again.
    await b.mgr.sendMessage(id, 'still there?')
    await untilIdle(b.mgr, id)
    assert.equal(restored.calls('start_dev_server').length, 3)
    b.close()
  })
})
