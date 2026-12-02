import { describe, expect, it } from 'bun:test'
import type { SandboxContext, SandboxPtyEvent } from '../../types.js'
import { createProcessManager } from '../../sandbox/process_manager.js'
import { detectPortFromLine, startDevServerTool } from '../start_dev_server.js'

function makeCtx(overrides: Partial<SandboxContext> = {}): SandboxContext {
  return {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    ...overrides,
  }
}

type PtyHandler = (ev: SandboxPtyEvent) => void

function makeMockRpc(opts: {
  startResult?: { ptyId: string; pid: number }
  emitEvents?: (emit: PtyHandler) => void
}) {
  let handler: PtyHandler | null = null
  let eventsEmitted = false

  return {
    call: async (_tool: string, _input: unknown) => {
      if (opts.startResult) return { ok: true, value: opts.startResult }
      return { ok: false, error: 'RPC failed' }
    },
    onPtyEvent: (cb: PtyHandler) => {
      handler = cb
      // Emit test events only on the first subscription (waitForPort, not crash handler)
      if (opts.emitEvents && !eventsEmitted) {
        eventsEmitted = true
        setTimeout(() => { if (handler) opts.emitEvents!(handler) }, 0)
      }
      return () => { handler = null }
    },
    close: () => {},
  }
}

describe('detectPortFromLine', () => {
  const cases: [string, number | undefined][] = [
    ['  Local:   http://localhost:3000/', 3000],
    ['listening on port 8080', 8080],
    ['ready at http://localhost:5173', 5173],
    ['started server on 0.0.0.0:4321', 4321],
    ['Server is listening on :9000', 9000],
    ['localhost:3000', 3000],
    ['No port here', undefined],
    ['port 80', undefined],         // 80 < 1024 → blocked
    [':443', undefined],            // 443 < 1024 → blocked
    ['http://example.com:3000', 3000],
  ]
  for (const [line, expected] of cases) {
    it(`"${line}" → ${expected ?? 'undefined'}`, () => {
      expect(detectPortFromLine(line)).toBe(expected)
    })
  }
})

describe('start_dev_server tool', () => {
  it('returns error when rpcClient is absent', async () => {
    const result = await startDevServerTool.call(
      { name: 'web', command: 'npm run dev' },
      makeCtx(),
    )
    expect(result.ok).toBe(false)
  })

  it('returns error when processManager is absent', async () => {
    const result = await startDevServerTool.call(
      { name: 'web', command: 'npm run dev' },
      makeCtx({
        rpcClient: makeMockRpc({ startResult: { ptyId: 'pty1', pid: 1 } }),
      }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toContain('process manager')
  })

  it('returns error when process is already running', async () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updateStatus('web', 'running')

    const result = await startDevServerTool.call(
      { name: 'web', command: 'npm run dev' },
      makeCtx({
        rpcClient: makeMockRpc({ startResult: { ptyId: 'pty1', pid: 1 } }),
        processManager: pm,
      }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toContain('already running')
  })

  it('uses port hint to skip pattern detection', async () => {
    const pm = createProcessManager()
    const rpc = makeMockRpc({ startResult: { ptyId: 'pty1', pid: 42 } })
    const emittedEvents: unknown[] = []

    const result = await startDevServerTool.call(
      { name: 'web', command: 'npm run dev', port: 3000 },
      makeCtx({
        rpcClient: rpc,
        processManager: pm,
        sessionId: 'sess-1',
        emitEvent: (ev) => emittedEvents.push(ev),
      }),
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value?.port).toBe(3000)
      expect(result.value?.url).toBe('http://sess-1-3000.preview.localhost:8080/')
    }
    expect(pm.get('web')?.status).toBe('running')
    expect(emittedEvents).toHaveLength(1)
    expect((emittedEvents[0] as { type: string }).type).toBe('preview:available')
  })

  it('detects port from stdout and emits preview:available', async () => {
    const pm = createProcessManager()
    const emittedEvents: unknown[] = []

    const rpc = makeMockRpc({
      startResult: { ptyId: 'pty1', pid: 99 },
      emitEvents: (emit) => {
        emit({ kind: 'pty:output', ptyId: 'pty1', data: '  Local: http://localhost:5173/' })
      },
    })

    const result = await startDevServerTool.call(
      { name: 'vite', command: 'npm run dev' },
      makeCtx({
        rpcClient: rpc,
        processManager: pm,
        sessionId: 'sess-2',
        emitEvent: (ev) => emittedEvents.push(ev),
      }),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value?.port).toBe(5173)
    expect(pm.get('vite')?.status).toBe('running')
    expect((emittedEvents[0] as { type: string; port: number }).port).toBe(5173)
  })

  it('returns error when process exits before port detected', async () => {
    const pm = createProcessManager()

    const rpc = makeMockRpc({
      startResult: { ptyId: 'pty1', pid: 10 },
      emitEvents: (emit) => {
        emit({ kind: 'pty:exit', ptyId: 'pty1', exitCode: 1, signal: null })
      },
    })

    const result = await startDevServerTool.call(
      { name: 'server', command: 'node broken.js' },
      makeCtx({ rpcClient: rpc, processManager: pm }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toContain('exited')
    expect(pm.get('server')?.status).toBe('crashed')
  })

  // Crash handler: the server dies after its port was announced. Each exit
  // restarts it; once restarts stop (cap reached, or the restart RPC fails)
  // the preview must be withdrawn, or Caddy and the UI keep a dead URL.
  function crashingRpc(startOk: (n: number) => boolean) {
    const handlers = new Set<PtyHandler>()
    let starts = 0
    return {
      starts: () => starts,
      exit: (ptyId: string) => {
        for (const h of [...handlers]) h({ kind: 'pty:exit', ptyId, exitCode: 1, signal: null })
      },
      rpc: {
        call: async () => {
          starts++
          return startOk(starts)
            ? { ok: true, value: { ptyId: `pty${starts}`, pid: starts } }
            : { ok: false, error: 'spawn failed' }
        },
        onPtyEvent: (cb: PtyHandler) => (handlers.add(cb), () => handlers.delete(cb)),
        close: () => {},
      },
    }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0))
  const unavailable = (evs: unknown[]) =>
    evs.filter((e) => (e as { type: string }).type === 'preview:unavailable') as Array<{ port: number; reason: string }>

  it('emits preview:unavailable(crashed) once restarts are exhausted', async () => {
    const pm = createProcessManager()
    const events: unknown[] = []
    const r = crashingRpc(() => true)
    const result = await startDevServerTool.call(
      { name: 'web', command: 'python3 -m http.server 3000', port: 3000 },
      makeCtx({ rpcClient: r.rpc, processManager: pm, sessionId: 's', emitEvent: (e) => events.push(e) }),
    )
    expect(result.ok).toBe(true)
    // MAX_CRASH_RESTARTS = 3 crashes: the third exit gives up.
    for (let i = 1; i <= 3; i++) {
      r.exit(`pty${i}`)
      await flush()
    }
    expect(r.starts()).toBe(3) // initial + 2 restarts
    expect(unavailable(events)).toEqual([{ type: 'preview:unavailable', sessionId: 's', port: 3000, reason: 'crashed' } as never])
    expect(pm.get('web')?.status).toBe('crashed')
  })

  it('emits preview:unavailable(crashed) when the restart RPC fails', async () => {
    const pm = createProcessManager()
    const events: unknown[] = []
    const r = crashingRpc((n) => n === 1)
    await startDevServerTool.call(
      { name: 'web', command: 'npm run dev', port: 3000 },
      makeCtx({ rpcClient: r.rpc, processManager: pm, sessionId: 's', emitEvent: (e) => events.push(e) }),
    )
    r.exit('pty1')
    await flush()
    expect(unavailable(events).map((e) => [e.port, e.reason])).toEqual([[3000, 'crashed']])
  })

  it('does not withdraw the preview while restarts succeed', async () => {
    const pm = createProcessManager()
    const events: unknown[] = []
    const r = crashingRpc(() => true)
    await startDevServerTool.call(
      { name: 'web', command: 'npm run dev', port: 3000 },
      makeCtx({ rpcClient: r.rpc, processManager: pm, sessionId: 's', emitEvent: (e) => events.push(e) }),
    )
    r.exit('pty1')
    await flush()
    expect(unavailable(events)).toHaveLength(0)
    expect(pm.get('web')?.status).toBe('running')
  })

  it('returns error when RPC start_dev_server call fails', async () => {
    const pm = createProcessManager()
    const rpc = makeMockRpc({})  // no startResult → returns error

    const result = await startDevServerTool.call(
      { name: 'web', command: 'npm run dev' },
      makeCtx({ rpcClient: rpc, processManager: pm }),
    )
    expect(result.ok).toBe(false)
  })
})
