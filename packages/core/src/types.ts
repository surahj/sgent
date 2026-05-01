import type { LRUCache } from 'lru-cache'
import type { ZodType } from 'zod'
import type { FileState } from './tools/sandbox/read-file-state.js'
import type { PermissionMode } from './permissions/modes.js'

export type { PermissionMode }

// ─── Terminal Reasons ────────────────────────────────────────────────────────
// The typed return value of the agent loop generator. Every possible reason
// the loop can stop is represented here so callers handle all cases.

export type TerminalReason =
  | { type: 'completed' }
  | { type: 'aborted'; reason: string }
  | { type: 'max_turns'; turns: number }
  | { type: 'token_budget_exhausted'; totalTokens: number }
  | { type: 'unrecoverable_error'; error: Error }
  | { type: 'permission_denied'; tool: string; input: unknown }

// ─── Model Events ─────────────────────────────────────────────────────────────
// Raw streaming events from the LLM provider adapter. The agent loop reacts
// to these without knowing which provider produced them.

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

export type ModelEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_delta'; id: string; jsonDelta: string }
  | { type: 'tool_use_stop'; id: string }
  | { type: 'message_stop'; usage: TokenUsage }
  | { type: 'error'; error: Error }

// ─── Agent Events ─────────────────────────────────────────────────────────────
// Higher-level events yielded by the agent loop to callers (CLI, WS handler).
// Includes tool lifecycle and turn boundaries.

export type AgentEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_result'; id: string; name: string; result: ToolResult<unknown> }
  | { type: 'turn_start'; turn: number }
  | { type: 'turn_end'; turn: number; usage: TokenUsage }
  | { type: 'terminal'; reason: TerminalReason }
  | { type: 'permission:requested'; promptId: string; tool: string; input: unknown; reason: string }
  | { type: 'permission:resolved'; promptId: string; decision: 'allow' | 'deny'; via: 'hook' | 'rule' | 'tool' | 'mode' | 'prompt' | 'timeout'; ruleId?: string }
  | { type: 'permission:timeout'; promptId: string }

// ─── Tool System ──────────────────────────────────────────────────────────────

export interface ToolResult<T> {
  ok: boolean
  value?: T
  error?: string
  // true if the result was cut due to size budget
  truncated?: boolean
}

// Minimal RPC client interface — fully implemented in Phase 08.
export interface SandboxRpcClient {
  call<T>(tool: string, input: unknown): Promise<ToolResult<T>>
  close(): void
}

// Injected into every tool call. v0.1 carries the fake FS; v0.2 carries the
// RPC client for the real container.
export interface SandboxContext {
  type: 'fake-fs' | 'sandbox-rpc'
  fakeFs?: Map<string, string>
  rpcClient?: SandboxRpcClient
  abortSignal: AbortSignal
  // Per-session staleness tracking — populated by read_file, checked by edit_file.
  readFileStateCache?: LRUCache<string, FileState>
}

export interface Tool<TInput = unknown, TOutput = unknown> {
  name: string
  description: string
  // Zod schema; converted via zodToJsonSchema() for the Anthropic tools API
  inputSchema: ZodType<TInput>
  call(input: TInput, ctx: SandboxContext): Promise<ToolResult<TOutput>>
  isConcurrencySafe(input: TInput): boolean
  isReadOnly(input: TInput): boolean
  // 'passthrough' defers to the mode-based default
  checkPermissions(input: TInput, ctx: SandboxContext): 'allow' | 'deny' | 'ask' | 'passthrough'
}

// ─── Session ──────────────────────────────────────────────────────────────────
// In-memory representation of one conversation. v0.3+ persists this to SQLite.

export type MessageRole = 'user' | 'assistant'

// API-shaped content blocks (Anthropic format) so we can pass directly to the SDK.
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }

export interface Message {
  role: MessageRole
  content: ContentBlock[]
}

export interface Session {
  id: string
  messages: Message[]
  abortController: AbortController
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  permissionMode: PermissionMode
}

// ─── Provider Adapter Interface ───────────────────────────────────────────────

export interface CallModelOptions {
  messages: Message[]
  systemPrompt: string
  tools: Tool[]
  signal: AbortSignal
  model: string
}

export interface LLMProvider {
  stream(options: CallModelOptions): AsyncIterable<ModelEvent>
}
