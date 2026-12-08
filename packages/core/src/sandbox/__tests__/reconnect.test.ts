import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SandboxContext } from '../../types.js'
import { SandboxOrchestrator } from '../orchestrator.js'

// reconnectExisting is how the backend looks for containers that survived a
// restart. It must never start (or restore) one: at boot it runs for every
// session with a saved preview, and waking them all would be a container
// storm.

type Internals = {
  tryReconnectContainer(id: string): Promise<SandboxContext | null>
  startSession(id: string): Promise<SandboxContext>
}

const ctx = (): SandboxContext => ({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })

function make(found: SandboxContext | null, delayMs = 0) {
  const o = new SandboxOrchestrator()
  const internals = o as unknown as Internals
  let lookups = 0
  let starts = 0
  const log: string[] = []
  internals.tryReconnectContainer = async () => {
    lookups++
    log.push('lookup')
    await new Promise((r) => setTimeout(r, delayMs))
    log.push('done')
    return found
  }
  internals.startSession = async () => {
    starts++
    return ctx()
  }
  return { o, log, lookups: () => lookups, starts: () => starts }
}

describe('SandboxOrchestrator.reconnectExisting', () => {
  it('returns null and starts nothing when the session has no container', async () => {
    const m = make(null)
    expect(await m.o.reconnectExisting('s1')).toBeNull()
    expect(m.starts()).toBe(0)
  })

  it('returns a surviving container', async () => {
    const found = ctx()
    const m = make(found)
    expect(await m.o.reconnectExisting('s1')).toBe(found)
  })

  it('shares one lookup between concurrent callers', async () => {
    const m = make(ctx(), 20)
    const [a, b] = await Promise.all([m.o.reconnectExisting('s1'), m.o.reconnectExisting('s1')])
    expect(a).toBe(b)
    expect(m.lookups()).toBe(1)
  })

  it('makes a concurrent ensureContainer wait instead of attaching a second client', async () => {
    const m = make(null, 20)
    const looking = m.o.reconnectExisting('s1')
    const ensured = m.o.ensureContainer('s1')
    await looking
    await ensured
    // ensureContainer ran its own lookup only after the first one finished.
    expect(m.log).toEqual(['lookup', 'done', 'lookup', 'done'])
    expect(m.starts()).toBe(1)
  })
})

// ── Restore notification, stale-image migration, preserved-container tracking

type Hib = { hibernate: (id: string, cid: string) => Promise<{ ok: true } | { ok: false; reason: string }> }

function withDocker(o: SandboxOrchestrator, opts: { status?: string; image: string; current: string }) {
  ;(o as unknown as { docker: unknown }).docker = {
    getContainer: () => ({ inspect: async () => ({ Id: 'cid', Image: opts.image, State: { Status: opts.status ?? 'running' }, Config: { Env: ['SGENT_RPC_TOKEN=t'], Labels: { 'sgent.egress': 'host' } } }) }),
    getImage: () => ({ inspect: async () => ({ Id: opts.current }) }),
  }
}

function withHibernator(o: SandboxOrchestrator, result: { ok: true } | { ok: false; reason: string }) {
  const calls: string[] = []
  const hib: Hib = { hibernate: async (id, cid) => (calls.push(`${id}:${cid}`), result) }
  ;(o as unknown as { hibernator: Hib }).hibernator = hib
  return calls
}

describe('SandboxOrchestrator stale-image migration', () => {
  const migrate = (o: SandboxOrchestrator) => (o as unknown as { migrateIfStale(id: string): Promise<void> }).migrateIfStale('s1')
  const quiet = <T>(fn: () => Promise<T>) => {
    const [log, warn] = [console.log, console.warn]
    console.log = console.warn = () => {}
    return fn().finally(() => { console.log = log; console.warn = warn })
  }

  it('hibernates a running container built from an older image', async () => {
    const o = new SandboxOrchestrator()
    withDocker(o, { image: 'sha:old', current: 'sha:new' })
    const calls = withHibernator(o, { ok: true })
    await quiet(() => migrate(o))
    expect(calls).toEqual(['s1:cid'])
  })

  it('leaves current, stopped or missing containers alone', async () => {
    for (const d of [{ image: 'sha:new', current: 'sha:new' }, { image: 'sha:old', current: 'sha:new', status: 'exited' }]) {
      const o = new SandboxOrchestrator()
      withDocker(o, d)
      const calls = withHibernator(o, { ok: true })
      await migrate(o)
      expect(calls).toEqual([])
    }
    const o = new SandboxOrchestrator()
    ;(o as unknown as { docker: unknown }).docker = { getContainer: () => ({ inspect: async () => { throw new Error('no such container') } }) }
    const calls = withHibernator(o, { ok: true })
    await migrate(o)
    expect(calls).toEqual([])
  })

  it('keeps the old container when it cannot be removed', async () => {
    const o = new SandboxOrchestrator()
    withDocker(o, { image: 'sha:old', current: 'sha:new' })
    withHibernator(o, { ok: false, reason: 'remove failed: conflict' })
    await expect(quiet(() => migrate(o))).resolves.toBeUndefined()
  })
})

describe('SandboxOrchestrator restore notification', () => {
  it('passes the restored container to onSessionRestored listeners', async () => {
    const restoredCtx = ctx()
    const o = new SandboxOrchestrator({
      sessionRepo: { get: () => ({ status: 'hibernated' }) } as never,
    })
    const internals = o as unknown as {
      migrateIfStale(): Promise<void>
      sessions: Map<string, unknown>
      hibernator: { restore(id: string, start: () => Promise<unknown>): Promise<string> }
      startSession(id: string): Promise<SandboxContext>
    }
    internals.migrateIfStale = async () => {}
    internals.startSession = async (id) => {
      internals.sessions.set(id, { containerId: 'new', ctx: restoredCtx })
      return restoredCtx
    }
    internals.hibernator = { restore: async (id, start) => (await start(), id) }
    const seen: Array<[string, SandboxContext]> = []
    o.onSessionRestored((id, c) => seen.push([id, c]))
    expect(await o.ensureContainer('s1')).toBe(restoredCtx)
    expect(seen).toEqual([['s1', restoredCtx]])
  })
})

describe('SandboxOrchestrator preserved containers', () => {
  it('starts the idle clock for containers kept across a backend restart', async () => {
    const o = new SandboxOrchestrator({ poolSize: 0, idleMs: 60_000, sessionRepo: {} as never, snapshotDir: '/tmp' })
    ;(o as unknown as { docker: unknown }).docker = {
      listContainers: async () => [
        { Id: 'c-kept', State: 'running', Labels: { 'sgent.session': 'kept' } },
        { Id: 'c-off', State: 'exited', Labels: { 'sgent.session': 'off' } },
      ],
      getImage: () => ({ inspect: async () => ({ Id: 'sha:img' }) }), // boot checks the image is present
    }
    await o.cleanupStale(new Set(['kept', 'off']))
    const dataDir = mkdtempSync(join(tmpdir(), 'sgent-orch-')) // boot writes instance.id here
    await o.boot(dataDir)
    rmSync(dataDir, { recursive: true, force: true })
    const hib = (o as unknown as { hibernator: { tracked: Map<string, { containerId: string }>; stop(): void } }).hibernator
    hib.stop()
    const tracked = hib.tracked
    expect([...tracked.entries()].map(([id, t]) => [id, t.containerId])).toEqual([['kept', 'c-kept']])
  })
})
