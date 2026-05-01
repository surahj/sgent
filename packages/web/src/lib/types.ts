export interface SessionDto {
  id: string
  projectId: string
  title: string
  status: 'idle' | 'running' | 'hibernated'
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
  createdAt: string
  updatedAt: string
}

export interface PermissionPromptDto {
  promptId: string
  tool: string
  input: unknown
  reason: string
}

export type PermissionDecision = 'once' | 'session' | 'always' | 'deny'

// Mirror of AgentEvent from @sgent/core — inlined to avoid cross-package dep
export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool:start'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool:result'; toolCallId: string; result: unknown }
  | { type: 'turn:end'; reason: string }
  | { type: 'error'; message: string }
  | { type: 'permission:requested'; promptId: string; tool: string; input: unknown; reason: string }
  | { type: 'permission:resolved'; promptId: string; decision: string }
  | { type: string; [key: string]: unknown }
