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

// v1.0 phase 28: the preview route's upstream comes from the orchestrator —
// the container's name in network mode (any port), the published port or
// bridge IP otherwise.

const reply: LLMProvider = {
  defaultModel: 'scripted',
  async *stream(): AsyncIterable<ModelEvent> {
    yield { type: 'text_delta', delta: 'ok' }
    yield { type: 'message_stop', usage: { inputTokens: 1, outputTokens: 1 } }
  },
}

type Loaded = { containerId: string; hostPort: number; rpc: { host: string; port: number }; containerIp: string; previewHostPorts: Record<number, number>; ctx: SandboxContext }

async function routesFor(dir: string, network: string | undefined, loaded: Omit<Loaded, 'ctx'> | null, port: number): Promise<{ id: string; routes: PreviewRouteRequest[] }> {
  const { db, projects, sessions, messages, rules } = openSgentDb(join(dir, 'sgent.db'))
  const routes: PreviewRouteRequest[] = []
  const caddy = {
    addRoute: async (r: PreviewRouteRequest) => (routes.push(r), true),
    removeRoute: async () => true,
    removeSession: async () => 0,
  } as unknown as CaddyManager
  const orchestrator = new SandboxOrchestrator({ sandboxNetwork: network, instanceId: 'test' })
  const ctx: SandboxContext = { type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }
  const mgr = new SessionManager({
    fanout: new SessionFanout(),
    orchestrator,
    provider: reply,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => Promise.resolve(ctx),
    caddy,
  })
  mgr.boot()
  const { id } = await mgr.create('upstream')
  if (loaded) {
    ;(orchestrator as unknown as { sessions: Map<string, Loaded> }).sessions.set(id, { ...loaded, ctx })
  }
  await mgr.sendMessage(id, 'go')
  const deadline = Date.now() + 5_000
  while (mgr.isInFlight(id)) {
    if (Date.now() > deadline) throw new Error('turn did not complete')
    await new Promise((r) => setTimeout(r, 10))
  }
  ctx.emitEvent!({ type: 'preview:available', sessionId: id, port, url: 'x' })
  await new Promise((r) => setTimeout(r, 20))
  db.close()
  return { id, routes }
}

describe('preview route upstream', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sgent-upstream-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('network mode: dials sgent-<id>:<port> for a non-3000 port, with a loopback Host header', async () => {
    const loaded = { containerId: 'c', hostPort: 0, rpc: { host: 'n', port: 7700 }, containerIp: '10.9.0.5', previewHostPorts: {} }
    const { id, routes } = await routesFor(dir, 'sgent-sandboxes', loaded, 5173)
    assert.deepEqual(routes, [{ sessionId: id, port: 5173, upstreamHost: `sgent-${id}`, upstreamPort: 5173, hostHeader: '127.0.0.1:5173' }])
  })

  it('published mode: dials the published host port for 3000', async () => {
    const loaded = { containerId: 'c', hostPort: 49001, rpc: { host: '127.0.0.1', port: 49001 }, containerIp: '172.17.0.9', previewHostPorts: { 3000: 49002 } }
    const { id, routes } = await routesFor(dir, undefined, loaded, 3000)
    assert.deepEqual(routes, [{ sessionId: id, port: 3000, upstreamHost: '127.0.0.1', upstreamPort: 49002, hostHeader: '127.0.0.1:49002' }])
  })

  it('published mode: other ports go to the bridge IP, as before', async () => {
    const loaded = { containerId: 'c', hostPort: 49001, rpc: { host: '127.0.0.1', port: 49001 }, containerIp: '172.17.0.9', previewHostPorts: { 3000: 49002 } }
    const { id, routes } = await routesFor(dir, undefined, loaded, 8000)
    assert.deepEqual(routes, [{ sessionId: id, port: 8000, upstreamHost: '172.17.0.9', upstreamPort: 8000, hostHeader: '172.17.0.9:8000' }])
  })

  it('no live container: loopback on the same port, as before', async () => {
    const { id, routes } = await routesFor(dir, undefined, null, 3000)
    assert.deepEqual(routes, [{ sessionId: id, port: 3000, upstreamHost: '127.0.0.1', upstreamPort: 3000, hostHeader: '127.0.0.1:3000' }])
  })
})
