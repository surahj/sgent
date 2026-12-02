import { describe, expect, it } from 'bun:test'
import type { ManagedProcess } from '../../types.js'
import { createProcessManager } from '../process_manager.js'

// SessionManager persists dev servers from these notifications; a missed
// one means a server isn't restarted after a restore (or a stopped one is).
describe('ProcessManager onChange', () => {
  function track() {
    const seen: Array<Pick<ManagedProcess, 'name' | 'status' | 'port'>> = []
    const pm = createProcessManager((p) => seen.push({ name: p.name, status: p.status, port: p.port }))
    return { pm, seen }
  }

  it('reports register, port, status and reconcile changes', () => {
    const { pm, seen } = track()
    pm.register('web', 1, { ptyId: 'p', spec: { command: 'x' } })
    pm.updatePort('web', 3000)
    pm.updateStatus('web', 'running')
    pm.reconcile()
    expect(seen.map((s) => s.status)).toEqual(['starting', 'starting', 'running', 'crashed'])
    expect(seen[2]!.port).toBe(3000)
  })

  it('keeps the spec across a re-register without one', () => {
    const pm = createProcessManager()
    pm.register('web', 1, { spec: { command: 'npm run dev' } })
    pm.register('web', 2)
    expect(pm.get('web')?.spec).toEqual({ command: 'npm run dev' })
  })

  it('ignores updates for unknown names and survives a throwing listener', () => {
    const pm = createProcessManager(() => { throw new Error('boom') })
    const warn = console.warn
    console.warn = () => {}
    try {
      expect(() => pm.register('web', 1)).not.toThrow()
      expect(() => pm.updateStatus('nope', 'running')).not.toThrow()
    } finally {
      console.warn = warn
    }
  })
})
