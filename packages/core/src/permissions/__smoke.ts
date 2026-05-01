/**
 * Phase 14 smoke — permissions unit tests.
 * Run with: pnpm --filter @sgent/core smoke:permissions
 *
 * Categories:
 *  1. Rule pattern matching (command, path, substring, scope, precedence)
 *  2. Resolution chain order (bypass → rule → tool → mode → prompt)
 *  3. Mode defaults (plan, acceptEdits, bypassPermissions, default)
 *  4. Prompt path (once / session / always / deny, persist behaviour)
 *  5. Abort / signal cancellation
 */

import type { Tool, SandboxContext } from '../types.js'
import type { Rule } from './rules.js'
import { ruleMatches, bestRuleMatch } from './rules.js'
import { resolvePermission } from './resolver.js'
import type { ResolverContext, PromptResponse, PromptRequest } from './resolver.js'

// ─── Minimal test harness ─────────────────────────────────────────────────────

let passed = 0
let failed = 0

function eq<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed++
    process.stdout.write('.')
  } else {
    failed++
    process.stdout.write(`\n✗ ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(actual)}\n`)
  }
}

function assert(cond: unknown, label: string): void {
  if (cond) { passed++; process.stdout.write('.') }
  else { failed++; process.stdout.write(`\n✗ ${label}\n`) }
}

// ─── Test fixtures ────────────────────────────────────────────────────────────

const CTX = { sessionId: 'sess1', projectId: 'default' }

function makeRule(overrides: Partial<Rule> & Pick<Rule, 'tool' | 'decision'>): Rule {
  return {
    id: 'r1',
    scope: 'global',
    ...overrides,
  }
}

function makeTool(
  name: string,
  opts: {
    readonly?: boolean
    checkPermissions?: 'allow' | 'deny' | 'ask' | 'passthrough'
  } = {},
): Tool {
  return {
    name,
    description: name,
    inputSchema: { safeParse: (v: unknown) => ({ success: true, data: v }) } as never,
    call: async () => ({ ok: true, value: 'done' }),
    isConcurrencySafe: () => true,
    isReadOnly: () => opts.readonly ?? false,
    checkPermissions: () => opts.checkPermissions ?? 'passthrough',
  }
}

function noPrompt(): Promise<PromptResponse> {
  throw new Error('prompt should not be called')
}

function makeCtx(overrides: Partial<ResolverContext> = {}): ResolverContext {
  return {
    sessionId: 'sess1',
    projectId: 'default',
    mode: 'default',
    rules: [],
    prompt: noPrompt,
    persistRule: () => {},
    signal: new AbortController().signal,
    ...overrides,
  }
}

// ─── 1. Rule pattern matching ─────────────────────────────────────────────────

console.log('\n[commandPatterns]')

const cmdRule = (pattern: string, decision: 'allow' | 'deny' = 'allow') =>
  makeRule({ tool: 'run_command', pattern, decision })

// exact match
assert(ruleMatches(cmdRule('ls'), 'run_command', { command: 'ls' }, CTX), 'exact ls')
assert(!ruleMatches(cmdRule('ls'), 'run_command', { command: 'ls -la' }, CTX), 'exact ls no match ls -la')

// trailing * = rest
assert(ruleMatches(cmdRule('ls *'), 'run_command', { command: 'ls /workspace' }, CTX), 'ls * -> ls /workspace')
assert(ruleMatches(cmdRule('ls *'), 'run_command', { command: 'ls -la /workspace' }, CTX), 'ls * trailing -> multi args')
assert(!ruleMatches(cmdRule('ls *'), 'run_command', { command: 'ls' }, CTX), 'ls * no match ls alone')

// per-token *
assert(ruleMatches(cmdRule('which *'), 'run_command', { command: 'which node' }, CTX), 'which *')
assert(!ruleMatches(cmdRule('which *'), 'run_command', { command: 'ls node' }, CTX), 'which * wrong cmd')

// deny pattern
assert(ruleMatches(cmdRule('rm -rf *', 'deny'), 'run_command', { command: 'rm -rf /' }, CTX), 'rm -rf * matches')

// wrong tool
assert(!ruleMatches(cmdRule('ls'), 'read_file', { command: 'ls' }, CTX), 'wrong tool')

console.log('\n[pathPatterns]')

const pathRule = (pattern: string, tool = 'read_file') =>
  makeRule({ tool, pattern, decision: 'allow' })

// ** recursive
assert(ruleMatches(pathRule('/workspace/**'), 'read_file', { path: '/workspace/src/foo.ts' }, CTX), '** recursive')
assert(ruleMatches(pathRule('/workspace/**'), 'read_file', { path: '/workspace/a/b/c.txt' }, CTX), '** deep')
assert(!ruleMatches(pathRule('/workspace/**'), 'read_file', { path: '/etc/passwd' }, CTX), '** no match outside')

// * single segment
assert(ruleMatches(pathRule('/workspace/*'), 'read_file', { path: '/workspace/foo.ts' }, CTX), '* single segment')
assert(!ruleMatches(pathRule('/workspace/*'), 'read_file', { path: '/workspace/a/b.ts' }, CTX), '* no nested')

// exact path
assert(ruleMatches(pathRule('/workspace', 'list_dir'), 'list_dir', { path: '/workspace' }, CTX), '/workspace exact')

console.log('\n[scopePrecedence]')

const sessRule = makeRule({ id: 'sess', tool: 'run_command', pattern: 'git *', decision: 'allow', scope: 'session', scopeId: 'sess1' })
const globalRule = makeRule({ id: 'glob', tool: 'run_command', pattern: 'git *', decision: 'deny', scope: 'global' })

const best1 = bestRuleMatch([globalRule, sessRule], 'run_command', { command: 'git status' }, CTX)
eq(best1?.id, 'sess', 'session rule wins over global')
eq(best1?.decision, 'allow', 'session allow beats global deny')

// deny beats allow within same scope
const allow = makeRule({ id: 'a1', tool: 'run_command', pattern: 'rm *', decision: 'allow', scope: 'global' })
const deny  = makeRule({ id: 'd1', tool: 'run_command', pattern: 'rm *', decision: 'deny',  scope: 'global' })
const best2 = bestRuleMatch([allow, deny], 'run_command', { command: 'rm foo' }, CTX)
eq(best2?.decision, 'deny', 'deny wins within scope')

// specificity: longer pattern wins
const broad   = makeRule({ id: 'br', tool: 'run_command', pattern: 'git *',    decision: 'allow', scope: 'global' })
const specific = makeRule({ id: 'sp', tool: 'run_command', pattern: 'git push', decision: 'deny',  scope: 'global' })
const best3 = bestRuleMatch([broad, specific], 'run_command', { command: 'git push' }, CTX)
eq(best3?.id, 'sp', 'more specific pattern wins')

// no pattern = any input
const noPatternRule = makeRule({ id: 'np', tool: 'run_command', decision: 'allow', scope: 'global' })
assert(ruleMatches(noPatternRule, 'run_command', { command: 'anything' }, CTX), 'no pattern matches all')

// ─── 2. Resolution chain ─────────────────────────────────────────────────────

console.log('\n[resolutionChain]')

{
  // Hook fires first and short-circuits
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    hooks: [async () => ({ kind: 'allow' as const })],
    rules: [makeRule({ tool: 'run_command', decision: 'deny', scope: 'global' })],
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'allow', 'hook allow short-circuits rule')
  eq(r.via, 'hook', 'via=hook')
}

{
  // Rule fires before tool.checkPermissions
  const tool = makeTool('run_command', { checkPermissions: 'deny' })
  const ctx = makeCtx({
    rules: [makeRule({ tool: 'run_command', decision: 'allow', scope: 'global' })],
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'allow', 'rule allow overrides tool deny')
  eq(r.via, 'rule', 'via=rule')
}

{
  // Tool's deny stops at step 3
  const tool = makeTool('run_command', { checkPermissions: 'deny' })
  const r = await resolvePermission(tool, { command: 'ls' }, makeCtx())
  eq(r.kind, 'deny', 'tool deny')
  eq(r.via, 'tool', 'via=tool')
}

{
  // Tool allow
  const tool = makeTool('run_command', { checkPermissions: 'allow' })
  const r = await resolvePermission(tool, { command: 'ls' }, makeCtx())
  eq(r.kind, 'allow', 'tool allow')
  eq(r.via, 'tool', 'via=tool')
}

// ─── 3. Mode defaults ─────────────────────────────────────────────────────────

console.log('\n[modeDefaults]')

{
  // bypassPermissions auto-allows everything
  const tool = makeTool('run_command')
  const r = await resolvePermission(tool, { command: 'rm -rf /' }, makeCtx({ mode: 'bypassPermissions' }))
  eq(r.kind, 'allow', 'bypass allows rm -rf')
  eq(r.via, 'mode', 'via=mode')
}

{
  // plan mode denies non-readonly
  const writeTool = makeTool('write_file', { readonly: false })
  const r = await resolvePermission(writeTool, { path: '/x' }, makeCtx({ mode: 'plan' }))
  eq(r.kind, 'deny', 'plan denies write')
  eq(r.via, 'mode', 'via=mode plan')
}

{
  // plan mode allows readonly
  const readTool = makeTool('read_file', { readonly: true })
  const r = await resolvePermission(readTool, { path: '/x' }, makeCtx({ mode: 'plan' }))
  eq(r.kind, 'allow', 'plan allows readonly')
}

{
  // acceptEdits auto-allows edit_file
  const editTool = makeTool('edit_file')
  const r = await resolvePermission(editTool, { path: '/x' }, makeCtx({ mode: 'acceptEdits' }))
  eq(r.kind, 'allow', 'acceptEdits allows edit_file')
  eq(r.via, 'mode', 'via=mode acceptEdits')
}

{
  // acceptEdits prompts for run_command
  let prompted = false
  const runTool = makeTool('run_command')
  const ctx = makeCtx({
    mode: 'acceptEdits',
    prompt: async () => { prompted = true; return { decision: 'deny' } },
  })
  await resolvePermission(runTool, { command: 'ls' }, ctx)
  assert(prompted, 'acceptEdits prompts for run_command')
}

{
  // default mode: passthrough + no rules → prompt
  let prompted = false
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    mode: 'default',
    prompt: async () => { prompted = true; return { decision: 'deny' } },
  })
  await resolvePermission(tool, { command: 'ls' }, ctx)
  assert(prompted, 'default mode reaches prompt')
}

// ─── 4. Prompt path ───────────────────────────────────────────────────────────

console.log('\n[promptPath]')

{
  // 'once' — allow, no rule persisted
  const persisted: unknown[] = []
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    prompt: async () => ({ decision: 'once' }),
    persistRule: (r) => persisted.push(r),
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'allow', 'once allows')
  eq(persisted.length, 0, 'once does not persist')
}

{
  // 'session' — allow + persists session-scoped rule
  const persisted: Array<{ scope: string }> = []
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    prompt: async () => ({ decision: 'session' }),
    persistRule: (r) => persisted.push(r),
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'allow', 'session allows')
  eq(persisted.length, 1, 'session persists 1 rule')
  eq(persisted[0]?.scope, 'session', 'session scope')
}

{
  // 'always' — allow + persists global rule
  const persisted: Array<{ scope: string }> = []
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    prompt: async () => ({ decision: 'always' }),
    persistRule: (r) => persisted.push(r),
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'allow', 'always allows')
  eq(persisted[0]?.scope, 'global', 'always scope=global')
}

{
  // 'deny' — deny, nothing persisted
  const persisted: unknown[] = []
  const tool = makeTool('run_command')
  const ctx = makeCtx({
    prompt: async () => ({ decision: 'deny' }),
    persistRule: (r) => persisted.push(r),
  })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'deny', 'prompt deny')
  eq(persisted.length, 0, 'deny persists nothing')
}

// ─── 5. Abort / signal ───────────────────────────────────────────────────────

console.log('\n[abortSignal]')

{
  // Already-aborted signal causes prompt to deny immediately
  const ac = new AbortController()
  ac.abort()
  const tool = makeTool('run_command')
  const ctx = makeCtx({ signal: ac.signal })
  const r = await resolvePermission(tool, { command: 'ls' }, ctx)
  eq(r.kind, 'deny', 'aborted signal -> deny at prompt')
}

// ─── Done ─────────────────────────────────────────────────────────────────────

console.log(`\n\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
