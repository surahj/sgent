// ─── Rule shape ──────────────────────────────────────────────────────────────

export interface Rule {
  id: string
  scope: 'global' | 'session' | 'project'
  scopeId?: string | null
  tool: string
  /** null / undefined = match any input */
  pattern?: string | null
  decision: 'allow' | 'deny'
}

// ─── Subject extraction ───────────────────────────────────────────────────────

// Tools whose pattern matches the `path` field of their input.
const PATH_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'list_dir', 'search_text'])

function getMatchSubject(toolName: string, input: unknown): string {
  if (toolName === 'run_command') {
    const cmd = (input as Record<string, unknown>)?.command
    return typeof cmd === 'string' ? cmd : ''
  }
  if (PATH_TOOLS.has(toolName)) {
    const path = (input as Record<string, unknown>)?.path
    return typeof path === 'string' ? path : ''
  }
  try {
    return JSON.stringify(input)
  } catch {
    return ''
  }
}

// ─── Pattern matching ─────────────────────────────────────────────────────────

/**
 * Single-segment glob token match.
 * `*` = any sequence of chars (no path-separator semantics here).
 * `?` = exactly one char.
 */
function matchToken(pattern: string, subject: string): boolean {
  let re = '^'
  for (const ch of pattern) {
    if (ch === '*') re += '.*'
    else if (ch === '?') re += '.'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  re += '$'
  return new RegExp(re).test(subject)
}

/**
 * File-path glob.
 * `**` = any path including slashes (recursive).
 * `*`  = any chars within a single path segment.
 * `?`  = exactly one char within a segment.
 */
function matchPath(pattern: string, subject: string): boolean {
  const norm = (s: string) => (s.replace(/\/+$/, '') || '/')
  let re = '^'
  let i = 0
  const p = norm(pattern)
  for (; i < p.length; ) {
    if (p[i] === '*' && p[i + 1] === '*') {
      re += '.*'
      i += 2
      if (p[i] === '/') i++ // consume adjacent slash
    } else if (p[i] === '*') {
      re += '[^/]*'
      i++
    } else if (p[i] === '?') {
      re += '[^/]'
      i++
    } else {
      re += (p[i] as string).replace(/[.+^${}()|[\]\\]/g, '\\$&')
      i++
    }
  }
  re += '$'
  return new RegExp(re).test(norm(subject))
}

/**
 * Command token match.
 * Tokenizes both pattern and command by whitespace and matches per-token.
 * The last pattern token may be `*` to consume any remaining subject tokens.
 */
function matchCommand(pattern: string, subject: string): boolean {
  const pToks = pattern.trim().split(/\s+/)
  const sToks = subject.trim().split(/\s+/)

  // Trailing `*` in last pattern position = match the rest (one or more tokens)
  const lastP = pToks[pToks.length - 1]
  if (lastP === '*' && pToks.length <= sToks.length) {
    const prefix = pToks.slice(0, -1)
    return prefix.every((pt, i) => matchToken(pt, sToks[i] ?? ''))
  }

  if (pToks.length !== sToks.length) return false
  return pToks.every((pt, i) => matchToken(pt, sToks[i] ?? ''))
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function ruleMatches(
  rule: Rule,
  toolName: string,
  input: unknown,
  ctx: { sessionId: string; projectId: string },
): boolean {
  if (rule.tool !== toolName) return false

  // Scope check
  if (rule.scope === 'session' && rule.scopeId !== ctx.sessionId) return false
  if (rule.scope === 'project' && rule.scopeId !== ctx.projectId) return false

  // No pattern = matches any input
  if (!rule.pattern) return true

  const subject = getMatchSubject(toolName, input)

  if (toolName === 'run_command') return matchCommand(rule.pattern, subject)
  if (PATH_TOOLS.has(toolName)) return matchPath(rule.pattern, subject)
  return subject.includes(rule.pattern)
}

// Scope priority: session=0 (highest), project=1, global=2
const SCOPE_PRI: Record<Rule['scope'], number> = { session: 0, project: 1, global: 2 }
// Decision priority: deny=0 wins over allow=1
const DECISION_PRI: Record<Rule['decision'], number> = { deny: 0, allow: 1 }

function specificity(pattern: string | null | undefined): number {
  if (!pattern) return 0
  return [...pattern].filter((c) => c !== '*' && c !== '?').length
}

/** Returns the single best-matching rule, or undefined if none match. */
export function bestRuleMatch(
  rules: Rule[],
  toolName: string,
  input: unknown,
  ctx: { sessionId: string; projectId: string },
): Rule | undefined {
  const hits = rules.filter((r) => ruleMatches(r, toolName, input, ctx))
  if (hits.length === 0) return undefined

  hits.sort((a, b) => {
    const sd = SCOPE_PRI[a.scope] - SCOPE_PRI[b.scope]
    if (sd !== 0) return sd
    const dd = DECISION_PRI[a.decision] - DECISION_PRI[b.decision]
    if (dd !== 0) return dd
    return specificity(b.pattern) - specificity(a.pattern)
  })

  return hits[0]
}
