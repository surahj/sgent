import { randomUUID } from 'node:crypto'
import type { Tool } from '../types.js'
import type { PermissionMode } from './modes.js'
import type { Rule } from './rules.js'
import { bestRuleMatch } from './rules.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PromptRequest {
  promptId: string
  sessionId: string
  tool: string
  input: unknown
  reason: string
}

/** What the user (or system) chose when prompted. */
export type PromptDecision = 'once' | 'session' | 'always' | 'deny'

export interface PromptResponse {
  decision: PromptDecision
  /** Optional pattern to scope the persisted rule. Defaults to matching any input. */
  pattern?: string
}

export interface Resolution {
  kind: 'allow' | 'deny'
  via: 'hook' | 'rule' | 'tool' | 'mode' | 'prompt' | 'timeout'
  ruleId?: string
  reason?: string
}

export type PermissionHook = (
  toolName: string,
  input: unknown,
  ctx: ResolverContext,
) => Promise<{ kind: 'allow' | 'deny' } | { kind: 'pass' }>

export interface ResolverContext {
  sessionId: string
  projectId: string
  mode: PermissionMode
  /** All rules applicable to this session (global + project + session). */
  rules: Rule[]
  hooks?: PermissionHook[]
  /** Called when none of the earlier steps can decide; must surface a prompt to the user. */
  prompt: (req: PromptRequest) => Promise<PromptResponse>
  /** Called after a prompt resolves with 'session' or 'always' to persist the rule. */
  persistRule: (input: {
    scope: 'session' | 'global'
    scopeId?: string
    tool: string
    pattern?: string
    decision: 'allow' | 'deny'
  }) => void
  signal: AbortSignal
  timeoutMs?: number
}

// ─── Resolution chain ─────────────────────────────────────────────────────────

export async function resolvePermission(
  tool: Tool,
  input: unknown,
  ctx: ResolverContext,
): Promise<Resolution> {
  // 1. Hooks
  for (const hook of ctx.hooks ?? []) {
    const d = await hook(tool.name, input, ctx)
    if (d.kind === 'allow' || d.kind === 'deny') {
      return { kind: d.kind, via: 'hook' }
    }
  }

  // 2. Rules
  const matchCtx = { sessionId: ctx.sessionId, projectId: ctx.projectId }
  const match = bestRuleMatch(ctx.rules, tool.name, input, matchCtx)
  if (match) {
    return match.decision === 'allow'
      ? { kind: 'allow', via: 'rule', ruleId: match.id }
      : { kind: 'deny', via: 'rule', ruleId: match.id, reason: 'denied by rule' }
  }

  // 3. Tool's own checkPermissions
  const toolDecision = tool.checkPermissions(input, ctx as never)
  if (toolDecision === 'allow') return { kind: 'allow', via: 'tool' }
  if (toolDecision === 'deny') return { kind: 'deny', via: 'tool', reason: `${tool.name} denied` }
  // 'ask' falls through to prompt; 'passthrough' continues to mode

  // 4. Mode defaults
  if (ctx.mode === 'bypassPermissions') return { kind: 'allow', via: 'mode' }

  if (ctx.mode === 'plan') {
    if (!tool.isReadOnly(input)) {
      return { kind: 'deny', via: 'mode', reason: 'plan mode is read-only' }
    }
    return { kind: 'allow', via: 'mode' }
  }

  if (ctx.mode === 'acceptEdits') {
    if (tool.name === 'edit_file' || tool.name === 'write_file') {
      return { kind: 'allow', via: 'mode' }
    }
  }

  // 5. Prompt (default mode, or 'ask' from tool, or non-readonly in acceptEdits)
  if (toolDecision === 'ask' || ctx.mode === 'default' || ctx.mode === 'acceptEdits') {
    return promptUser(tool, input, ctx)
  }

  // Unreachable for valid modes — fail closed
  return { kind: 'deny', via: 'mode', reason: 'no rule matched' }
}

async function promptUser(tool: Tool, input: unknown, ctx: ResolverContext): Promise<Resolution> {
  if (ctx.signal.aborted) {
    return { kind: 'deny', via: 'prompt', reason: 'session aborted' }
  }

  const promptId = randomUUID()
  const req: PromptRequest = {
    promptId,
    sessionId: ctx.sessionId,
    tool: tool.name,
    input,
    reason: `${tool.name} requires permission`,
  }

  let response: PromptResponse
  try {
    response = await ctx.prompt(req)
  } catch (err) {
    // Surface why no decision arrived: the agent must be able to tell an
    // unanswered prompt apart from the user actively denying the call.
    const reason = err instanceof Error && err.message ? err.message : 'prompt timed out or errored'
    return { kind: 'deny', via: 'timeout', reason }
  }

  const { decision, pattern } = response

  if (decision === 'deny') {
    return { kind: 'deny', via: 'prompt', reason: 'user denied' }
  }

  // 'once' — allow this call only, no rule persisted
  if (decision === 'once') {
    return { kind: 'allow', via: 'prompt' }
  }

  // 'session' — persist a session-scoped rule
  if (decision === 'session') {
    ctx.persistRule({
      scope: 'session',
      scopeId: ctx.sessionId,
      tool: tool.name,
      ...(pattern !== undefined ? { pattern } : {}),
      decision: 'allow',
    })
    return { kind: 'allow', via: 'prompt' }
  }

  // 'always' — persist a global rule
  if (decision === 'always') {
    ctx.persistRule({
      scope: 'global',
      tool: tool.name,
      ...(pattern !== undefined ? { pattern } : {}),
      decision: 'allow',
    })
    return { kind: 'allow', via: 'prompt' }
  }

  return { kind: 'deny', via: 'prompt', reason: 'unknown decision' }
}
