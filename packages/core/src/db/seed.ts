import type { Db } from './driver.js'

export const DEFAULT_PROJECT_ID = 'default'

/**
 * Per-1M-token prices (USD) by model id. `input` is uncached input (providers
 * report cached tokens separately as cacheRead). Prices drift — users can edit
 * them via PUT /api/settings/pricing. Seeded once; existing installs keep
 * their table. A model missing here has no known price (cost unknown, not $0).
 * OpenRouter reports each request's real cost, so its models need no entry.
 */
export const DEFAULT_PRICING = {
  // Anthropic published rates, Apr 2026.
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-opus-4-7': { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-haiku-4-5': { input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08 },
  // OpenAI published rates (no cache-write premium).
  'gpt-4o': { input: 2.5, output: 10.0, cacheWrite: 2.5, cacheRead: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheWrite: 0.15, cacheRead: 0.075 },
  // DeepSeek peak-hour rates, api-docs.deepseek.com 2026-12-08 (off-peak is half).
  'deepseek-flash': { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.006 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96, cacheWrite: 1.32, cacheRead: 0.044 },
}

/**
 * Default permission rules. Tightened per phase 14 §6 — we don't blanket-allow
 * `cat *` or unbounded `read_file`; only safe shell-info verbs and
 * /workspace-scoped reads.
 */
export const DEFAULT_RULES = [
  { tool: 'run_command', pattern: 'ls', decision: 'allow' },
  { tool: 'run_command', pattern: 'ls *', decision: 'allow' },
  { tool: 'run_command', pattern: 'pwd', decision: 'allow' },
  { tool: 'run_command', pattern: 'which *', decision: 'allow' },
  { tool: 'run_command', pattern: 'node -v', decision: 'allow' },
  { tool: 'run_command', pattern: 'npm -v', decision: 'allow' },
  { tool: 'run_command', pattern: 'python -V', decision: 'allow' },
  { tool: 'run_command', pattern: 'rm -rf *', decision: 'deny' },
  { tool: 'run_command', pattern: 'rm -rf /*', decision: 'deny' },
  { tool: 'read_file', pattern: '/workspace/**', decision: 'allow' },
  { tool: 'list_dir', pattern: '/workspace/**', decision: 'allow' },
  { tool: 'list_dir', pattern: '/workspace', decision: 'allow' },
] as const

/**
 * Seed first-boot defaults. INSERT OR IGNORE so re-running on an existing DB
 * is a no-op — preserves user edits.
 */
export function seed(db: Db, now = Date.now()): void {
  db.transaction(() => {
    db.prepare<[string, string, number]>(
      'INSERT OR IGNORE INTO projects(id, name, created_at) VALUES(?, ?, ?)',
    ).run(DEFAULT_PROJECT_ID, 'Default', now)

    const settings = db.prepare<[string, string]>(
      'INSERT OR IGNORE INTO settings(key, value) VALUES(?, ?)',
    )
    settings.run('pricing', JSON.stringify(DEFAULT_PRICING))
    settings.run('default_rules', JSON.stringify(DEFAULT_RULES))
  })
}
