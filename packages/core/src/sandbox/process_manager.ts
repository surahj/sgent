import type { DevServerSpec, ManagedProcess, ProcessManager } from '../types.js'

export class ProcessManagerImpl implements ProcessManager {
  private processes = new Map<string, ManagedProcess>()

  /** `onChange` fires after every status/port change, with the entry. */
  constructor(private readonly onChange?: (proc: ManagedProcess) => void) {}

  private changed(proc: ManagedProcess): void {
    try {
      this.onChange?.(proc)
    } catch (err) {
      console.warn('[process-manager] onChange failed:', err instanceof Error ? err.message : err)
    }
  }

  register(name: string, pid: number, opts?: { port?: number; ptyId?: string; spec?: DevServerSpec }): void {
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
    const spec = opts?.spec ?? existing?.spec
    if (spec !== undefined) entry.spec = spec
    this.processes.set(name, entry)
    this.changed(entry)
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
      this.changed(proc)
    }
  }

  updatePort(name: string, port: number): void {
    const proc = this.processes.get(name)
    if (proc) {
      proc.port = port
      this.changed(proc)
    }
  }

  reconcile(): string[] {
    const affected: string[] = []
    for (const proc of this.processes.values()) {
      if (proc.status === 'running' || proc.status === 'starting') {
        proc.crashCount++
        proc.status = 'crashed'
        affected.push(proc.name)
        this.changed(proc)
      }
    }
    return affected
  }
}

export function createProcessManager(onChange?: (proc: ManagedProcess) => void): ProcessManager {
  return new ProcessManagerImpl(onChange)
}
