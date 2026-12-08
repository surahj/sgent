export interface SessionDto {
  id: string
  projectId: string
  title: string
  status: 'idle' | 'running' | 'hibernated'
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
  createdAt: string
  updatedAt: string
  /** Epoch ms of the last turn (list endpoint). */
  lastTurnAt?: number
}

// Shape returned by GET /api/sessions/:id — includes full message history
export interface SessionDetailDto extends SessionDto {
  messages: Array<{
    role: 'user' | 'assistant'
    content: Array<{ type: string; [key: string]: unknown }>
  }>
  /** Last WS eventId already reflected in `messages`; replayed events up to it are not chat content. */
  historyEventId?: number
}

export interface PermissionPromptDto {
  promptId: string
  tool: string
  input: unknown
  reason: string
}

export type PermissionDecision = 'once' | 'session' | 'always' | 'deny'

export type PreviewUnavailableReason = 'crashed' | 'stopped' | 'restored' | 'hibernated'

// Mirror of AgentEvent from @sgent/core — must stay in sync with packages/core/src/types.ts
export type AgentEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_start'; id: string; name: string }
  | { type: 'tool_call_input'; id: string; name: string; input: unknown }
  | { type: 'tool_call_result'; id: string; name: string; result: { ok: boolean; value?: unknown; error?: string; truncated?: boolean } }
  | { type: 'turn_start'; turn: number }
  | { type: 'turn_end'; turn: number; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }
  | { type: 'terminal'; reason: { type: string; [key: string]: unknown } }
  | { type: 'permission:requested'; promptId: string; tool: string; input: unknown; reason: string }
  | { type: 'permission:resolved'; promptId: string; decision: 'allow' | 'deny'; via: string }
  | { type: 'permission:timeout'; promptId: string }
  | { type: 'preview:available'; sessionId: string; port: number; url: string }
  | { type: 'preview:unavailable'; sessionId: string; port: number; reason: PreviewUnavailableReason }
  | { type: 'deploy:done'; url: string; projectName: string }
  | { type: 'context:compressed'; messagesCompressed: number }
  | { type: string; [key: string]: unknown }

// Synthetic event injected client-side when user sends a message
export type UserMessageEvent = { type: 'user:message'; text: string }

// ── File tree ─────────────────────────────────────────────────────────────────

export interface DirEntry {
  name: string
  kind: 'file' | 'dir'
}

export interface OpenFile {
  path: string
  content: string
  sha: string
  dirty: boolean
  externallyModified: boolean
}

// ── PTY terminals ─────────────────────────────────────────────────────────────

export interface PtyTab {
  ptyId: string
  title: string
  exited: boolean
}
