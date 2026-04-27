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
