import { describe, expect, test } from 'bun:test'
import type { Tool } from '../../types.js'
import { resolvePermission, type PromptResponse, type ResolverContext } from '../resolver.js'
import { bestRuleMatch, type Rule } from '../rules.js'

const deployTool = {
  name: 'deploy',
  checkPermissions: () => 'ask',
  isReadOnly: () => false,
} as unknown as Tool

const deployInput = { projectPath: 'out', projectName: 'hello-sgent' }
const scope = { sessionId: 's1', projectId: 'p1' }

function ctxWith(prompt: ResolverContext['prompt'], persisted: unknown[] = []): ResolverContext {
  return {
    ...scope,
    mode: 'default',
    rules: [],
    prompt,
    persistRule: (r) => persisted.push(r),
    signal: new AbortController().signal,
  }
}

describe('resolvePermission prompt outcomes', () => {
  test('a prompt that errors reports why — not "user denied"', async () => {
    const r = await resolvePermission(
      deployTool,
      deployInput,
      ctxWith(() => Promise.reject(new Error('no response within 5 minutes'))),
    )
    expect(r).toEqual({ kind: 'deny', via: 'timeout', reason: 'no response within 5 minutes' })
  })

  test('an explicit deny is reported as the user denying', async () => {
    const r = await resolvePermission(
      deployTool,
      deployInput,
      ctxWith(() => Promise.resolve<PromptResponse>({ decision: 'deny' })),
    )
    expect(r).toEqual({ kind: 'deny', via: 'prompt', reason: 'user denied' })
  })

  test('"allow for session" without a pattern persists a rule that matches any input', async () => {
    const persisted: unknown[] = []
    const r = await resolvePermission(
      deployTool,
      deployInput,
      ctxWith(() => Promise.resolve<PromptResponse>({ decision: 'session' }), persisted),
    )
    expect(r.kind).toBe('allow')
    expect(persisted).toEqual([{ scope: 'session', scopeId: 's1', tool: 'deploy', decision: 'allow' }])
  })
})

describe('rule patterns for tools without a natural subject', () => {
  const rule = (pattern: string | null): Rule => ({
    id: 'r1',
    scope: 'session',
    scopeId: 's1',
    tool: 'deploy',
    pattern,
    decision: 'allow',
  })

  test('a pattern-less rule matches every deploy call', () => {
    expect(bestRuleMatch([rule(null)], 'deploy', deployInput, scope)?.id).toBe('r1')
  })

  test('using the tool name as the pattern never matches (the old UI default)', () => {
    expect(bestRuleMatch([rule('deploy')], 'deploy', deployInput, scope)).toBeUndefined()
  })
})
