import { describe, expect, it } from 'bun:test'
import type { SandboxContext } from '../../types.js'
import { createProcessManager } from '../../sandbox/process_manager.js'
import { abortProcessTool } from '../abort_process.js'

function makeCtx(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

describe('abort_process', () => {
  it('returns error when rpcClient is absent', async () => {
    const result = await abortProcessTool.call({ name: 'web' }, makeCtx())
    expect(result.ok).toBe(false)
  })

  it('unknown process: RPC ok → wasRunning=false (idempotent)', async () => {
    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: true, value: { killed: false } }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: createProcessManager(),
    })
    const result = await abortProcessTool.call({ name: 'ghost' }, ctx)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value?.wasRunning).toBe(false)
  })

  it('unknown process: ESRCH error → ok=true (idempotent)', async () => {
    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: false, error: 'ESRCH: no such process' }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: createProcessManager(),
    })
    const result = await abortProcessTool.call({ name: 'ghost' }, ctx)
    expect(result.ok).toBe(true)
  })

  it('running process: marks stopped and calls RPC', async () => {
    const pm = createProcessManager()
    pm.register('web', 100)
    pm.updateStatus('web', 'running')

    let rpcCalled = false
    const ctx = makeCtx({
      rpcClient: {
        call: async () => { rpcCalled = true; return { ok: true, value: { killed: true } } },
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: pm,
    })
    const result = await abortProcessTool.call({ name: 'web' }, ctx)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value?.wasRunning).toBe(true)
    expect(rpcCalled).toBe(true)
    expect(pm.get('web')?.status).toBe('stopped')
  })

  it('running process with a port: emits preview:unavailable(stopped)', async () => {
    const pm = createProcessManager()
    pm.register('web', 100, { port: 3000 })
    pm.updateStatus('web', 'running')
    const events: unknown[] = []
    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: true, value: { killed: true } }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: pm,
      sessionId: 's',
      emitEvent: (e) => events.push(e),
    })
    await abortProcessTool.call({ name: 'web' }, ctx)
    expect(events).toEqual([{ type: 'preview:unavailable', sessionId: 's', port: 3000, reason: 'stopped' }])
  })

  it('stopping an already-stopped or portless process emits nothing', async () => {
    const pm = createProcessManager()
    pm.register('stopped', 1, { port: 3000 })
    pm.updateStatus('stopped', 'stopped')
    pm.register('worker', 2)
    pm.updateStatus('worker', 'running')
    const events: unknown[] = []
    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: true, value: { killed: true } }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: pm,
      emitEvent: (e) => events.push(e),
    })
    await abortProcessTool.call({ name: 'stopped' }, ctx)
    await abortProcessTool.call({ name: 'worker' }, ctx)
    expect(events).toHaveLength(0)
  })

  it('already stopped process: wasRunning=false', async () => {
    const pm = createProcessManager()
    pm.register('web', 100)
    pm.updateStatus('web', 'stopped')

    const ctx = makeCtx({
      rpcClient: {
        call: async () => ({ ok: true, value: { killed: false } }),
        onPtyEvent: () => () => {},
        close: () => {},
      },
      processManager: pm,
    })
    const result = await abortProcessTool.call({ name: 'web' }, ctx)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value?.wasRunning).toBe(false)
  })

  it('is not concurrency-safe and not read-only', () => {
    expect(abortProcessTool.isConcurrencySafe({ name: 'x' })).toBe(false)
    expect(abortProcessTool.isReadOnly({ name: 'x' })).toBe(false)
  })
})
