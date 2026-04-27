import { randomUUID } from 'node:crypto'
import type { RpcResponse } from '@sgent/sandbox-rpc'
import { WebSocket } from 'ws'
import type { SandboxRpcClient, ToolResult } from '../types.js'

const CONNECT_TIMEOUT_MS = 5_000
const CALL_TIMEOUT_MS = 30_000

interface PendingCall {
  resolve: (r: ToolResult<unknown>) => void
  timer: NodeJS.Timeout
}

export class SandboxRpcClientImpl implements SandboxRpcClient {
  private pending = new Map<string, PendingCall>()
  private closed = false

  private constructor(private ws: WebSocket) {
    ws.on('message', (raw: Buffer | string) => this.dispatch(raw.toString()))
    ws.on('close', () => this.failAllPending('connection closed'))
    ws.on('error', () => this.failAllPending('connection error'))
  }

  private dispatch(raw: string): void {
    let resp: RpcResponse
    try {
      resp = JSON.parse(raw) as RpcResponse
    } catch {
      return
    }
    const p = this.pending.get(resp.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(resp.id)
    p.resolve(resp.ok ? { ok: true, value: resp.value } : { ok: false, error: resp.error })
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

  static connect(
    host: string,
    port: number,
    timeoutMs: number = CONNECT_TIMEOUT_MS,
  ): Promise<SandboxRpcClientImpl> {
    return new Promise((resolveConnect, rejectConnect) => {
      const ws = new WebSocket(`ws://${host}:${port}`)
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
    })
  }

  async call<T>(tool: string, input: unknown): Promise<ToolResult<T>> {
    if (this.closed) return { ok: false, error: 'RPC client closed' }
    const id = randomUUID()
    return new Promise((resolveCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolveCall({ ok: false, error: `Tool call timed out: ${tool}` })
      }, CALL_TIMEOUT_MS)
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
