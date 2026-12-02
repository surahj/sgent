import type { SandboxOrchestrator, SandboxRpcClientImpl } from '@sgent/core'
import type { PtyEvent } from '@sgent/core'
import type { SessionFanout } from './fanout.js'

interface ActivePty {
  ptyId: string
  unsubscribe: () => void
}

/**
 * Routes PTY control messages between browser WebSocket clients and the
 * sandbox RPC agent. Each session can have multiple concurrent PTYs.
 *
 * Terminal use counts as session activity: someone typing (or watching a
 * long build) in the terminal must not have the container hibernated away.
 */
export class PtyRelay {
  // sessionId → ptyId → unsubscribe fn
  private sessionPtys = new Map<string, Map<string, ActivePty>>()

  constructor(
    private readonly orchestrator: SandboxOrchestrator,
    private readonly fanout: SessionFanout,
  ) {}

  openPty(sessionId: string, ptyId: string, cols: number, rows: number, cwd?: string): void {
    const rpc = this.orchestrator.getRpcClient(sessionId)
    if (!rpc) {
      this.fanout.publish(sessionId, {
        type: 'pty:error',
        ptyId,
        message: 'No active sandbox — send a message first to boot it',
      })
      return
    }

    this.orchestrator.trackActivity(sessionId)
    // Subscribe to PTY events from the sandbox for this ptyId
    const unsubscribe = rpc.onPtyEvent((ev: PtyEvent) => {
      if (ev.ptyId !== ptyId) return
      switch (ev.kind) {
        case 'pty:opened':
          this.fanout.publish(sessionId, { type: 'pty:opened', ptyId: ev.ptyId, pid: ev.pid })
          return
        case 'pty:output':
          this.orchestrator.trackActivity(sessionId)
          this.fanout.publish(sessionId, { type: 'pty:output', ptyId: ev.ptyId, data: ev.data })
          return
        case 'pty:exit':
          this.fanout.publish(sessionId, { type: 'pty:exit', ptyId: ev.ptyId, exitCode: ev.exitCode })
          this.removePty(sessionId, ptyId)
          return
        case 'pty:error':
          this.fanout.publish(sessionId, { type: 'pty:error', ptyId: ev.ptyId, message: ev.message })
          return
      }
    })

    if (!this.sessionPtys.has(sessionId)) {
      this.sessionPtys.set(sessionId, new Map())
    }
    const ptys = this.sessionPtys.get(sessionId)!
    // Unsubscribe any existing listener for this ptyId before overwriting
    ptys.get(ptyId)?.unsubscribe()
    ptys.set(ptyId, { ptyId, unsubscribe })

    rpc.ptySend({ kind: 'pty:open', ptyId, cols, rows, ...(cwd !== undefined ? { cwd } : {}) })
  }

  input(sessionId: string, ptyId: string, data: string): void {
    const rpc = this.getRpcForPty(sessionId, ptyId)
    if (!rpc) return
    this.orchestrator.trackActivity(sessionId)
    rpc.ptySend({ kind: 'pty:input', ptyId, data })
  }

  resize(sessionId: string, ptyId: string, cols: number, rows: number): void {
    const rpc = this.getRpcForPty(sessionId, ptyId)
    if (!rpc) return
    this.orchestrator.trackActivity(sessionId)
    rpc.ptySend({ kind: 'pty:resize', ptyId, cols, rows })
  }

  closePty(sessionId: string, ptyId: string): void {
    const rpc = this.getRpcForPty(sessionId, ptyId)
    if (rpc) rpc.ptySend({ kind: 'pty:close', ptyId })
    this.removePty(sessionId, ptyId)
  }

  /** Remove all PTYs for a session (e.g. on session delete). */
  cleanup(sessionId: string): void {
    const ptys = this.sessionPtys.get(sessionId)
    if (!ptys) return
    for (const { unsubscribe } of ptys.values()) {
      unsubscribe()
    }
    this.sessionPtys.delete(sessionId)
  }

  private removePty(sessionId: string, ptyId: string): void {
    const ptys = this.sessionPtys.get(sessionId)
    if (!ptys) return
    ptys.get(ptyId)?.unsubscribe()
    ptys.delete(ptyId)
    if (ptys.size === 0) this.sessionPtys.delete(sessionId)
  }

  private getRpcForPty(sessionId: string, ptyId: string): SandboxRpcClientImpl | null {
    if (!this.sessionPtys.get(sessionId)?.has(ptyId)) return null
    return this.orchestrator.getRpcClient(sessionId)
  }
}
