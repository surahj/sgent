import { randomUUID } from 'node:crypto'
import type { PtyControl, PtyEvent, RpcResponse } from '@sgent/sandbox-rpc'
import { WebSocket } from 'ws'
import type { SandboxRpcClient, ToolResult } from '../types.js'

export type { PtyControl, PtyEvent }

const CONNECT_TIMEOUT_MS = 5_000
const CALL_TIMEOUT_MS = 30_000
// When the tool input carries its own timeout (run_command, deploy), the
// client must outlive the sandbox-side timer or it abandons calls the
// sandbox is still executing — the caller then retries against a process
// that is still running (e.g. two npm installs racing in node_modules).
const CALL_TIMEOUT_GRACE_MS = 10_000

interface PendingCall {
  resolve: (r: ToolResult<unknown>) => void
  timer: NodeJS.Timeout
}

export class SandboxRpcClientImpl implements SandboxRpcClient {
  private pending = new Map<string, PendingCall>()
  private closed = false
  private ptyListeners = new Set<(ev: PtyEvent) => void>()

  private constructor(private ws: WebSocket) {
    ws.on('message', (raw: Buffer | string) => this.dispatch(raw.toString()))
    ws.on('close', () => this.failAllPending('connection closed'))
    ws.on('error', () => this.failAllPending('connection error'))
  }

  private dispatch(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    // PTY events have `kind: 'pty:*'` — route to PTY listeners
    const o = parsed as Record<string, unknown>
    if (typeof o['kind'] === 'string' && (o['kind'] as string).startsWith('pty:')) {
      for (const cb of this.ptyListeners) cb(parsed as PtyEvent)
      return
    }
    // RPC responses have numeric `id`
    const resp = parsed as RpcResponse
    if (!resp.id) return
    const p = this.pending.get(resp.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(resp.id)
    p.resolve(resp.ok ? { ok: true, value: resp.value } : { ok: false, error: resp.error })
  }

  /** Send a PTY control message to the sandbox. */
  ptySend(msg: PtyControl): void {
    if (this.closed) return
    try { this.ws.send(JSON.stringify(msg)) } catch { /* closed */ }
  }

  /** Subscribe to PTY events from the sandbox. Returns an unsubscribe function. */
  onPtyEvent(cb: (ev: PtyEvent) => void): () => void {
    this.ptyListeners.add(cb)
    return () => this.ptyListeners.delete(cb)
  }

  private failAllPending(reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, error: reason })
    }
    this.pending.clear()
  }

  /** `token` is the sandbox's SGENT_RPC_TOKEN; the agent refuses connections without it. */
  static connect(
    host: string,
    port: number,
    timeoutMs: number = CONNECT_TIMEOUT_MS,
    token?: string,
  ): Promise<SandboxRpcClientImpl> {
    return new Promise((resolveConnect, rejectConnect) => {
      const ws = new WebSocket(`ws://${host}:${port}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {})
      const timer = setTimeout(() => {
        ws.terminate()
        rejectConnect(new Error(`RPC connect timeout to ${host}:${port}`))
      }, timeoutMs)
      ws.once('open', () => {
        clearTimeout(timer)
        resolveConnect(new SandboxRpcClientImpl(ws))
      })
      ws.once('error', (err) => {
        clearTimeout(timer)
        rejectConnect(err)
      })
      // A refused handshake can emit more than one error; never leave one unhandled.
      ws.on('error', () => {})
    })
  }

  async call<T>(tool: string, input: unknown): Promise<ToolResult<T>> {
    if (this.closed) return { ok: false, error: 'RPC client closed' }
    const id = randomUUID()
    const inputTimeout = (input as Record<string, unknown> | null)?.['timeout']
    const callTimeout =
      typeof inputTimeout === 'number' && inputTimeout > 0
        ? inputTimeout + CALL_TIMEOUT_GRACE_MS
        : CALL_TIMEOUT_MS
    return new Promise((resolveCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolveCall({ ok: false, error: `Tool call timed out: ${tool}` })
      }, callTimeout)
      this.pending.set(id, {
        resolve: resolveCall as (r: ToolResult<unknown>) => void,
        timer,
      })
      try {
        this.ws.send(JSON.stringify({ id, tool, input }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolveCall({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
  }

  close(): void {
    this.failAllPending('client closed')
    try {
      this.ws.close()
    } catch {
      // already closed
    }
  }
}
