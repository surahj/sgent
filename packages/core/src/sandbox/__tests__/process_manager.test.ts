import { describe, expect, it } from 'bun:test'
import { createProcessManager } from '../process_manager.js'

describe('ProcessManager', () => {
  it('register + get', () => {
    const pm = createProcessManager()
    pm.register('web', 1234)
    const proc = pm.get('web')
    expect(proc).toBeDefined()
    expect(proc?.name).toBe('web')
    expect(proc?.pid).toBe(1234)
    expect(proc?.status).toBe('starting')
    expect(proc?.crashCount).toBe(0)
  })

  it('all() returns all processes', () => {
    const pm = createProcessManager()
    pm.register('a', 1)
    pm.register('b', 2)
    expect(pm.all().length).toBe(2)
  })

  it('updateStatus: running → stopped', () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updateStatus('web', 'running')
    expect(pm.get('web')?.status).toBe('running')
    pm.updateStatus('web', 'stopped')
    expect(pm.get('web')?.status).toBe('stopped')
  })

  it('updateStatus: crashed increments crashCount', () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updateStatus('web', 'crashed')
    expect(pm.get('web')?.crashCount).toBe(1)
    pm.updateStatus('web', 'crashed')
    expect(pm.get('web')?.crashCount).toBe(2)
  })

  it('updatePort', () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updatePort('web', 3000)
    expect(pm.get('web')?.port).toBe(3000)
  })

  it('register preserves crashCount on re-registration', () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updateStatus('web', 'crashed')
    pm.updateStatus('web', 'crashed')
    expect(pm.get('web')?.crashCount).toBe(2)

    // Re-register (simulating restart)
    pm.register('web', 2, { ptyId: 'pty-2' })
    expect(pm.get('web')?.crashCount).toBe(2)
    expect(pm.get('web')?.pid).toBe(2)
    expect(pm.get('web')?.status).toBe('starting')
  })

  it('reconcile marks running and starting processes as crashed', () => {
    const pm = createProcessManager()
    pm.register('a', 1)
    pm.updateStatus('a', 'running')
    pm.register('b', 2)  // status: 'starting'
    pm.register('c', 3)
    pm.updateStatus('c', 'stopped')

    const affected = pm.reconcile()
    expect(affected.sort()).toEqual(['a', 'b'])
    expect(pm.get('a')?.status).toBe('crashed')
    expect(pm.get('b')?.status).toBe('crashed')
    expect(pm.get('c')?.status).toBe('stopped')
  })

  it('reconcile increments crashCount', () => {
    const pm = createProcessManager()
    pm.register('web', 1)
    pm.updateStatus('web', 'running')
    pm.reconcile()
    expect(pm.get('web')?.crashCount).toBe(1)
  })

  it('updateStatus on unknown name is a no-op', () => {
    const pm = createProcessManager()
    expect(() => pm.updateStatus('ghost', 'running')).not.toThrow()
  })
})
