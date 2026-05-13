// Wire protocol between the Sgent backend and the in-container RPC server.

export interface RpcRequest {
  id: string
  tool: string
  input: unknown
}

export interface RpcResponseOk {
  id: string
  ok: true
  value: unknown
}

export interface RpcResponseErr {
  id: string
  ok: false
  error: string
}

export type RpcResponse = RpcResponseOk | RpcResponseErr

// Internal handler return shape (no `id` — server attaches it).
export type HandlerResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string }

export type Handler = (input: unknown) => Promise<HandlerResult>

// Defensive structural check on incoming requests.
export function isRpcRequest(x: unknown): x is RpcRequest {
  if (typeof x !== 'object' || x === null) return false
  const o = x as Record<string, unknown>
  return typeof o['id'] === 'string' && typeof o['tool'] === 'string' && 'input' in o
}

// ── PTY channel ───────────────────────────────────────────────────────────────
// Multiplexed on the same WS alongside RPC. Framing: PTY messages have `kind`
// starting with "pty:" instead of `tool`+`id`.

export type PtyControl =
  | { kind: 'pty:open';   ptyId: string; shell?: string; cols: number; rows: number; cwd?: string }
  | { kind: 'pty:input';  ptyId: string; data: string }
  | { kind: 'pty:resize'; ptyId: string; cols: number; rows: number }
  | { kind: 'pty:close';  ptyId: string }

export type PtyEvent =
  | { kind: 'pty:opened'; ptyId: string; pid: number }
  | { kind: 'pty:output'; ptyId: string; data: string }
  | { kind: 'pty:exit';   ptyId: string; exitCode: number | null; signal: number | null }
  | { kind: 'pty:error';  ptyId: string; message: string }

export function isPtyControl(x: unknown): x is PtyControl {
  if (typeof x !== 'object' || x === null) return false
  const o = x as Record<string, unknown>
  return typeof o['kind'] === 'string' && (o['kind'] as string).startsWith('pty:')
}
