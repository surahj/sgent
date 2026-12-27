import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { SandboxContext, SandboxPtyEvent } from '../../types.js'
import { createProcessManager } from '../../sandbox/process_manager.js'
import { devServerTiming, startDevServerTool } from '../start_dev_server.js'

// v1.0 phase 34 (acceptance, bug C): `npx -y http-server -p 3000` spent more
// than 30 s downloading, start_dev_server reported a timeout but left the
// process running; it then bound :3000 untracked, with no preview, and the
// agent's next server on 3000 failed. Now silence (not total time) times out,
// and a server that times out is stopped.

type Handler = (ev: SandboxPtyEvent) => void
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function rig() {
  const calls: Array<{ tool: string; input: unknown }> = []
  let handler: Handler | null = null
  let nextPty = 1
  const rpc = {
    call: async (tool: string, input: unknown) => {
      calls.push({ tool, input })
      if (tool === 'start_dev_server') {
        const n = nextPty++
        return { ok: true, value: { ptyId: `pty${n}`, pid: 100 + n } }
      }
      return { ok: true, value: { killed: true } }
    },
    onPtyEvent: (cb: Handler) => {
      handler = cb
      return () => { if (handler === cb) handler = null }
    },
    close: () => {},
  }
  const emit = (ev: SandboxPtyEvent) => handler?.(ev)
  const pm = createProcessManager()
  const events: Array<{ type: string }> = []
  const ctx: SandboxContext = {
    type: 'sandbox-rpc',
    abortSignal: new AbortController().signal,
    rpcClient: rpc as never,
    processManager: pm,
    sessionId: 's1',
    emitEvent: (e) => events.push(e as { type: string }),
  }
  const aborts = () => calls.filter((c) => c.tool === 'abort_process')
  return { ctx, emit, pm, events, aborts }
}

const saved = { ...devServerTiming }
beforeEach(() => { devServerTiming.idleMs = 80; devServerTiming.maxMs = 600 })
afterEach(() => { Object.assign(devServerTiming, saved) })

describe('start_dev_server waiting for a port', () => {
  it('a slow start that keeps printing is not cut off (npx downloading)', async () => {
    const r = rig()
    const call = startDevServerTool.call({ name: 'static', command: 'npx -y http-server -p 3000' }, r.ctx)
    for (let i = 0; i < 8; i++) { await sleep(30); r.emit({ kind: 'pty:output', ptyId: 'pty1', data: '\\|/-' }) }
    // 240 ms in: three idle periods have passed, but never 80 ms of silence.
    r.emit({ kind: 'pty:output', ptyId: 'pty1', data: 'Available on:\n  http://127.0.0.1:3000\n' })
    const result = await call
    expect(result.ok).toBe(true)
    expect(result.value?.port).toBe(3000)
    expect(r.aborts()).toHaveLength(0)
  })

  it('silence times out, and the process is stopped so it frees the port', async () => {
    const r = rig()
    const result = await startDevServerTool.call({ name: 'static', command: 'npx -y http-server -p 3000' }, r.ctx)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('no output for')
    expect(result.error).toContain('Stopped "static"')
    expect(r.aborts()).toEqual([{ tool: 'abort_process', input: { pid: 101, ptyId: 'pty1' } }])
    expect(r.pm.get('static')?.status).toBe('stopped')
  })

  it('output without a port still gives up at the cap, and stops the process', async () => {
    const r = rig()
    const call = startDevServerTool.call({ name: 'chatty', command: 'npm run dev' }, r.ctx)
    const spam = setInterval(() => r.emit({ kind: 'pty:output', ptyId: 'pty1', data: 'compiling…\n' }), 20)
    const result = await call
    clearInterval(spam)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('no port after')
    expect(r.aborts()).toHaveLength(1)
  })

  it('a process that exits needs no stopping', async () => {
    const r = rig()
    const call = startDevServerTool.call({ name: 'broken', command: 'node nope.js' }, r.ctx)
    await sleep(10)
    r.emit({ kind: 'pty:exit', ptyId: 'pty1', exitCode: 1, signal: null })
    const result = await call
    expect(result.ok).toBe(false)
    expect(result.error).toContain('exited (code 1)')
    expect(r.aborts()).toHaveLength(0)
    expect(r.pm.get('broken')?.status).toBe('crashed')
  })

  it('a crash restart that then hangs is given up and stopped, not restarted in a loop', async () => {
    const r = rig()
    const call = startDevServerTool.call({ name: 'web', command: 'node server.js' }, r.ctx)
    await sleep(10)
    r.emit({ kind: 'pty:output', ptyId: 'pty1', data: 'listening on :4000\n' })
    expect((await call).ok).toBe(true)

    // It crashes; the restart (pty2) prints nothing and never opens a port.
    r.emit({ kind: 'pty:exit', ptyId: 'pty1', exitCode: 1, signal: null })
    await sleep(devServerTiming.idleMs + 100)
    expect(r.aborts()).toEqual([{ tool: 'abort_process', input: { pid: 102, ptyId: 'pty2' } }])
    expect(r.pm.get('web')?.status).toBe('stopped')
    expect(r.events.map((e) => e.type)).toContain('preview:unavailable')

    // Its exit after the kill doesn't start another one.
    r.emit({ kind: 'pty:exit', ptyId: 'pty2', exitCode: null, signal: 'SIGTERM' } as SandboxPtyEvent)
    await sleep(50)
    expect(r.pm.get('web')?.status).toBe('stopped')
  })
})
