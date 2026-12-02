import { describe, expect, it } from 'bun:test'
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
