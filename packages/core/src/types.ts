import type { LRUCache } from 'lru-cache'
import type { ZodType } from 'zod'
import type { FileState } from './tools/sandbox/read-file-state.js'
import type { PermissionMode } from './permissions/modes.js'

export type { PermissionMode }

// ─── Terminal Reasons ────────────────────────────────────────────────────────

export type TerminalReason =
  | { type: 'completed' }
  | { type: 'aborted'; reason: string }
  | { type: 'max_turns'; turns: number }
  | { type: 'token_budget_exhausted'; totalTokens: number }
  | { type: 'unrecoverable_error'; error: Error }
  | { type: 'permission_denied'; tool: string; input: unknown }
  | { type: 'compression_circuit_open' }

// ─── Model Events ─────────────────────────────────────────────────────────────

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  /** Cost in USD as reported by the provider (OpenRouter), when it reports one. */
  costUsd?: number
}

export type ModelEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_delta'; id: string; jsonDelta: string }
  | { type: 'tool_use_stop'; id: string }
  | { type: 'message_stop'; usage: TokenUsage }
  | { type: 'error'; error: Error }

// ─── Agent Events ─────────────────────────────────────────────────────────────

/**
 * Why a preview went away. `restored`/`hibernated`: the container was
 * replaced, so the old URL is dead until a dev server is started again.
 */
export type PreviewUnavailableReason = 'crashed' | 'stopped' | 'restored' | 'hibernated'

export type AgentEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_start'; id: string; name: string }
  /** The call's parsed arguments, once the model has finished streaming them. */
  | { type: 'tool_call_input'; id: string; name: string; input: unknown }
  | { type: 'tool_call_result'; id: string; name: string; result: ToolResult<unknown> }
  | { type: 'turn_start'; turn: number }
  | { type: 'turn_end'; turn: number; usage: TokenUsage }
  | { type: 'terminal'; reason: TerminalReason }
  | { type: 'permission:requested'; promptId: string; tool: string; input: unknown; reason: string }
  | { type: 'permission:resolved'; promptId: string; decision: 'allow' | 'deny'; via: 'hook' | 'rule' | 'tool' | 'mode' | 'prompt' | 'timeout'; ruleId?: string }
  | { type: 'permission:timeout'; promptId: string }
  | { type: 'preview:available'; sessionId: string; port: number; url: string }
  | { type: 'preview:unavailable'; sessionId: string; port: number; reason: PreviewUnavailableReason }
  | { type: 'deploy:done'; url: string; projectName: string }
  | { type: 'context:compressed'; messagesCompressed: number }

// ─── Tool System ──────────────────────────────────────────────────────────────

export interface ToolResult<T> {
  ok: boolean
  value?: T
  error?: string
  truncated?: boolean
}

// Minimal PTY event types duplicated from @sgent/sandbox-rpc to avoid
// circular dep between the interface definition and the implementation package.
export type SandboxPtyEvent =
  | { kind: 'pty:opened'; ptyId: string; pid: number }
  | { kind: 'pty:output'; ptyId: string; data: string }
  | { kind: 'pty:exit'; ptyId: string; exitCode: number | null; signal: number | null }
  | { kind: 'pty:error'; ptyId: string; message: string }

export interface SandboxRpcClient {
  call<T>(tool: string, input: unknown): Promise<ToolResult<T>>
  onPtyEvent(cb: (ev: SandboxPtyEvent) => void): () => void
  close(): void
}

// ─── Process Manager ──────────────────────────────────────────────────────────

/** How a dev server was started — enough to start it again. */
export interface DevServerSpec {
  command: string
  cwd?: string
  /** Port hint the agent passed to start_dev_server (not the detected one). */
  port?: number
}

export interface ManagedProcess {
  name: string
  pid: number
  port?: number
  status: 'starting' | 'running' | 'stopped' | 'crashed'
  startedAt: Date
  ptyId?: string
  crashCount: number
  /** Set for dev servers; lets the backend re-adopt or restart them. */
  spec?: DevServerSpec
}

export interface ProcessManager {
  register(name: string, pid: number, opts?: { port?: number; ptyId?: string; spec?: DevServerSpec }): void
  get(name: string): ManagedProcess | undefined
  all(): ManagedProcess[]
  updateStatus(name: string, status: ManagedProcess['status']): void
  updatePort(name: string, port: number): void
  reconcile(): string[]  // marks all running/starting → crashed; returns affected names
}

// ─── Deploy Plugin ────────────────────────────────────────────────────────────

export interface DeployOptions {
  projectPath: string
  projectName: string
  envVars?: Record<string, string>
}

export interface DeployResult {
  ok: boolean
  url?: string
  error?: string
}

export interface DeployPlugin {
  name: string
  deploy(opts: DeployOptions, ctx: SandboxContext): Promise<DeployResult>
}

// ─── Sandbox Context ──────────────────────────────────────────────────────────

export interface SandboxContext {
  type: 'fake-fs' | 'sandbox-rpc'
  fakeFs?: Map<string, string>
  rpcClient?: SandboxRpcClient
  abortSignal: AbortSignal
  readFileStateCache?: LRUCache<string, FileState>
  processManager?: ProcessManager
  sessionId?: string
  // Allows tools to emit AgentEvents mid-execution (e.g. preview:available).
  // Populated by the server's session manager; absent in tests that don't need it.
  emitEvent?: (event: AgentEvent) => void
}

export interface Tool<TInput = unknown, TOutput = unknown> {
  name: string
  description: string
  inputSchema: ZodType<TInput>
  call(input: TInput, ctx: SandboxContext): Promise<ToolResult<TOutput>>
  isConcurrencySafe(input: TInput): boolean
  isReadOnly(input: TInput): boolean
  checkPermissions(input: TInput, ctx: SandboxContext): 'allow' | 'deny' | 'ask' | 'passthrough'
}

// ─── Session ──────────────────────────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant'

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }

export interface Message {
  role: MessageRole
  content: ContentBlock[]
}

export interface CircuitBreakerState {
  compressionFailures: number
  // tool name → consecutive failure count; resets to 0 on success
  retryFailures: Record<string, number>
  // hash(name+input) → count in current turn; cleared at turn start
  loopHashes: Record<string, number>
}

export interface Session {
  id: string
  messages: Message[]
  abortController: AbortController
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  permissionMode: PermissionMode
  circuitBreakers: CircuitBreakerState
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
  /** Provider-suggested default model; used when the caller does not specify one. */
  readonly defaultModel: string
  /** Short provider name (`anthropic`, `openrouter`, …) for logs and errors. */
  readonly name?: string
  /**
   * Context window in tokens for `model`, when the provider knows it. Unknown
   * → undefined; the caller picks a fallback (see `resolveContextWindow`).
   */
  contextWindow?(model: string): Promise<number | undefined>
}
