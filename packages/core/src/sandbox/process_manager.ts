import type { ManagedProcess, ProcessManager } from '../types.js'

export class ProcessManagerImpl implements ProcessManager {
  private processes = new Map<string, ManagedProcess>()

  register(name: string, pid: number, opts?: { port?: number; ptyId?: string }): void {
    const existing = this.processes.get(name)
    const entry: ManagedProcess = {
      name,
      pid,
      status: 'starting',
      startedAt: new Date(),
      crashCount: existing?.crashCount ?? 0,
    }
    if (opts?.port !== undefined) entry.port = opts.port
    if (opts?.ptyId !== undefined) entry.ptyId = opts.ptyId
    this.processes.set(name, entry)
  }

  get(name: string): ManagedProcess | undefined {
    return this.processes.get(name)
  }

  all(): ManagedProcess[] {
    return [...this.processes.values()]
  }

  updateStatus(name: string, status: ManagedProcess['status']): void {
    const proc = this.processes.get(name)
    if (proc) {
      if (status === 'crashed') proc.crashCount++
      proc.status = status
    }
  }

  updatePort(name: string, port: number): void {
    const proc = this.processes.get(name)
    if (proc) proc.port = port
  }

  reconcile(): string[] {
    const affected: string[] = []
    for (const proc of this.processes.values()) {
      if (proc.status === 'running' || proc.status === 'starting') {
        proc.crashCount++
        proc.status = 'crashed'
        affected.push(proc.name)
      }
    }
    return affected
  }
}

export function createProcessManager(): ProcessManager {
  return new ProcessManagerImpl()
}
