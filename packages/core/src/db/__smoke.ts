/**
 * Phase 13 smoke. Exercises driver, migrations, seeding, repos, and
 * restart-resume against a real SQLite file in a tempdir.
 *
 * Run with: pnpm --filter @sgent/core smoke
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURRENT_SCHEMA_VERSION, openSgentDb, openDb, migrate, seed, DEFAULT_PROJECT_ID, DEFAULT_PRICING } from './index.js'
import { defaultSessionState } from './repo.js'
import type { ContentBlock } from '../types.js'

let passed = 0
let failed = 0
function eq<T>(actual: T, expected: T, label: string): void {
  if (actual === expected) {
    passed++
    process.stdout.write('.')
  } else {
    failed++
    process.stdout.write(`\n✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}\n`)
  }
}
function assert(cond: unknown, label: string): void {
  if (cond) {
    passed++
    process.stdout.write('.')
  } else {
    failed++
    process.stdout.write(`\n✗ ${label}\n`)
  }
}

function withTempDb<T>(fn: (path: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'sgent-db-'))
  const path = join(dir, 'sgent.db')
  try {
    return fn(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── Migration tests ───────────────────────────────────────────────────────────
function testMigrationFresh(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    eq(opened.migration.from, 0, 'fresh db: from = 0')
    eq(opened.migration.to, CURRENT_SCHEMA_VERSION, 'fresh db: migrated to current')
    assert(existsSync(path), 'db file created on disk')
    // Re-open: should be a no-op migration
    opened.db.close()
    const second = openSgentDb(path)
    eq(second.migration.from, CURRENT_SCHEMA_VERSION, 're-open: from = current')
    eq(second.migration.to, CURRENT_SCHEMA_VERSION, 're-open: to = current')
    second.db.close()
  })
}

function testPragmas(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const journal = opened.db
      .prepare<[], { journal_mode: string }>('PRAGMA journal_mode')
      .get()
    eq(journal?.journal_mode?.toLowerCase(), 'wal', 'journal_mode = WAL')
    const fk = opened.db
      .prepare<[], { foreign_keys: number }>('PRAGMA foreign_keys')
      .get()
    eq(fk?.foreign_keys, 1, 'foreign_keys = ON')
    const busy = opened.db
      .prepare<[], { timeout: number }>('PRAGMA busy_timeout')
      .get()
    eq(busy?.timeout, 5000, 'busy_timeout = 5000')
    opened.db.close()
  })
}

function testBootstrapWithoutSettingsTable(): void {
  // Build a DB with no tables at all, then confirm migrate() probes
  // sqlite_master and treats it as version 0.
  withTempDb((path) => {
    const db = openDb(path)
    const m = migrate(db)
    eq(m.from, 0, 'no settings table → from = 0')
    eq(m.to, CURRENT_SCHEMA_VERSION, 'no settings table → migrates up')
    db.close()
  })
}

// ── Seeding ───────────────────────────────────────────────────────────────────
function testSeeding(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const proj = opened.projects.get(DEFAULT_PROJECT_ID)
    assert(proj !== undefined, 'default project seeded')
    eq(proj?.name, 'Default', 'default project name')

    const pricing = opened.settings.get<typeof DEFAULT_PRICING>('pricing')
    assert(pricing !== undefined, 'pricing setting present')
    eq(pricing?.['claude-sonnet-4-6']?.input, 3.0, 'sonnet input price seeded')

    const rules = opened.settings.get<unknown[]>('default_rules')
    assert(Array.isArray(rules), 'default_rules array present')
    assert((rules?.length ?? 0) >= 10, 'default_rules has ≥10 entries')

    // Seed twice — should be idempotent
    seed(opened.db)
    const projAfter = opened.projects.get(DEFAULT_PROJECT_ID)
    eq(projAfter?.createdAt, proj?.createdAt, 'second seed preserves createdAt')

    opened.db.close()
  })
}

// ── Project repo ──────────────────────────────────────────────────────────────
function testProjectRepo(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const p = opened.projects
    p.upsert('alpha', 'Alpha')
    p.upsert('beta', 'Beta')
    eq(p.list().length, 3, 'list includes default + 2 new')
    eq(p.get('alpha')?.name, 'Alpha', 'get alpha')
    // Upsert with same id is no-op (preserves original name)
    p.upsert('alpha', 'Renamed')
    eq(p.get('alpha')?.name, 'Alpha', 'upsert is INSERT OR IGNORE — no clobber')
    opened.db.close()
  })
}

// ── Session repo ──────────────────────────────────────────────────────────────
function testSessionRepoCrud(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const s = opened.sessions

    const a = s.create({ projectId: DEFAULT_PROJECT_ID, title: 'first' })
    const b = s.create({ projectId: DEFAULT_PROJECT_ID, title: 'second' })
    eq(s.list().length, 2, 'list returns 2')

    eq(s.get(a.id)?.title, 'first', 'get a title')
    eq(s.get(a.id)?.status, 'idle', 'initial status idle')
    eq(s.get(a.id)?.state.permissionMode, 'default', 'initial permission mode')

    s.setStatus(a.id, 'running')
    eq(s.get(a.id)?.status, 'running', 'status -> running')

    const newState = defaultSessionState()
    newState.cost.input = 1234
    newState.cost.output = 56
    newState.cost.cacheRead = 7
    newState.lastEventId = 42
    s.updateState(a.id, newState)
    eq(s.get(a.id)?.state.cost.input, 1234, 'state.cost.input persisted')
    eq(s.get(a.id)?.state.lastEventId, 42, 'state.lastEventId persisted')

    eq(s.delete(a.id), true, 'delete a -> true')
    eq(s.delete(a.id), false, 'delete a again -> false')
    eq(s.list().length, 1, 'list 1 after delete')
    eq(s.get(a.id), undefined, 'get a -> undefined after delete')
    eq(s.get(b.id)?.id, b.id, 'b unaffected by a delete')

    // resetRunningToIdle
    s.setStatus(b.id, 'running')
    const reset = s.resetRunningToIdle()
    eq(reset, 1, 'resetRunningToIdle changes 1 row')
    eq(s.get(b.id)?.status, 'idle', 'b is idle after reset')

    opened.db.close()
  })
}

// ── Message repo ──────────────────────────────────────────────────────────────
function testMessageRepoOrdering(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const sess = opened.sessions.create({ projectId: DEFAULT_PROJECT_ID, title: 't' })
    const m = opened.messages

    const c1: ContentBlock[] = [{ type: 'text', text: 'hi' }]
    const c2: ContentBlock[] = [
      { type: 'text', text: 'sure, doing it' },
      { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.js' } },
    ]
    const c3: ContentBlock[] = [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'file contents' }]

    m.append({ sessionId: sess.id, turn: 1, ord: 0, role: 'user', content: c1 })
    m.append({ sessionId: sess.id, turn: 1, ord: 1, role: 'assistant', content: c2 })
    m.append({ sessionId: sess.id, turn: 1, ord: 2, role: 'tool', content: c3 })

    const all = m.listForSession(sess.id)
    eq(all.length, 3, '3 messages for session')
    eq(all[0]?.role, 'user', 'order 0 = user')
    eq(all[1]?.role, 'assistant', 'order 1 = assistant')
    eq(all[2]?.role, 'tool', 'order 2 = tool')
    eq((all[2]?.content[0] as { type: string }).type, 'tool_result', 'tool_result content roundtrip')

    eq(m.countForSession(sess.id), 3, 'count = 3')
    const max = m.maxPosition(sess.id)
    eq(max.turn, 1, 'max turn = 1')
    eq(max.ord, 2, 'max ord = 2')

    opened.db.close()
  })
}

// ── Cascade delete ────────────────────────────────────────────────────────────
function testCascadeDelete(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const sess = opened.sessions.create({ projectId: DEFAULT_PROJECT_ID, title: 't' })
    opened.messages.append({ sessionId: sess.id, turn: 1, ord: 0, role: 'user', content: [{ type: 'text', text: 'hi' }] })
    opened.messages.append({ sessionId: sess.id, turn: 1, ord: 1, role: 'assistant', content: [{ type: 'text', text: 'hello' }] })

    eq(opened.messages.countForSession(sess.id), 2, 'before delete: 2 msgs')
    opened.sessions.delete(sess.id)
    eq(opened.messages.countForSession(sess.id), 0, 'after delete: 0 msgs (cascaded)')

    opened.db.close()
  })
}

// ── Permission rules ──────────────────────────────────────────────────────────
function testRules(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const r = opened.rules

    const a = r.add({ scope: 'global', tool: 'run_command', pattern: 'git *', decision: 'allow' })
    const b = r.add({ scope: 'session', scopeId: 'sess-1', tool: 'edit_file', pattern: '/src/**', decision: 'allow' })
    const c = r.add({ scope: 'global', tool: 'run_command', pattern: 'rm -rf *', decision: 'deny' })

    eq(r.list().length, 3, 'list 3 rules')
    eq(r.list({ tool: 'run_command' }).length, 2, 'filter by tool')
    eq(r.list({ scope: 'session', scopeId: 'sess-1' }).length, 1, 'filter by scope+scopeId')

    eq(r.delete(a.id), true, 'delete rule a')
    eq(r.list().length, 2, 'list 2 after delete')

    void b
    void c
    opened.db.close()
  })
}

// ── Settings ──────────────────────────────────────────────────────────────────
function testSettings(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const s = opened.settings
    s.set('foo', { hello: 'world', n: 42 })
    eq(s.get<{ hello: string; n: number }>('foo')?.hello, 'world', 'json roundtrip')
    eq(s.get<{ hello: string; n: number }>('foo')?.n, 42, 'json number')
    s.set('bar', 'plain')
    eq(s.get<string>('bar'), 'plain', 'string roundtrip')
    eq(s.delete('foo'), true, 'delete foo')
    eq(s.get('foo'), undefined, 'foo gone after delete')
    opened.db.close()
  })
}

// ── Driver normalization ──────────────────────────────────────────────────────
function testParamNormalization(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    // boolean param coercion (better-sqlite3 rejects booleans natively)
    opened.db.exec('CREATE TEMP TABLE t (id INTEGER PRIMARY KEY, flag INTEGER)')
    const ins = opened.db.prepare<[unknown]>('INSERT INTO t(flag) VALUES(?)')
    ins.run(true)
    ins.run(false)
    const rows = opened.db.prepare<[], { flag: number }>('SELECT flag FROM t ORDER BY id').all()
    eq(rows[0]?.flag, 1, 'boolean true -> 1')
    eq(rows[1]?.flag, 0, 'boolean false -> 0')

    // lastInsertRowid is number, not bigint
    const r = ins.run(true)
    assert(typeof r.lastInsertRowid === 'number', 'lastInsertRowid is number')
    opened.db.close()
  })
}

// ── Restart-resume ────────────────────────────────────────────────────────────
function testRestartResume(): void {
  withTempDb((path) => {
    // Boot 1: create a session, append messages, leave it as 'running'
    const o1 = openSgentDb(path)
    const sess = o1.sessions.create({ projectId: DEFAULT_PROJECT_ID, title: 'persist me' })
    o1.messages.append({ sessionId: sess.id, turn: 1, ord: 0, role: 'user', content: [{ type: 'text', text: 'hi' }] })
    o1.messages.append({ sessionId: sess.id, turn: 1, ord: 1, role: 'assistant', content: [{ type: 'text', text: 'hello' }] })
    o1.sessions.setStatus(sess.id, 'running')
    const state = defaultSessionState()
    state.cost.input = 999
    o1.sessions.updateState(sess.id, state)
    o1.db.close()

    // Boot 2: simulate restart
    const o2 = openSgentDb(path)
    const reset = o2.sessions.resetRunningToIdle()
    eq(reset, 1, 'reset 1 stuck-running session')
    const reloaded = o2.sessions.get(sess.id)
    eq(reloaded?.title, 'persist me', 'title persisted')
    eq(reloaded?.status, 'idle', 'status now idle')
    eq(reloaded?.state.cost.input, 999, 'state preserved')
    const msgs = o2.messages.listForSession(sess.id)
    eq(msgs.length, 2, '2 messages preserved')
    eq(msgs[0]?.role, 'user', 'msg 0 role')
    eq(msgs[1]?.role, 'assistant', 'msg 1 role')
    o2.db.close()
  })
}

// ── Concurrent transaction safety ─────────────────────────────────────────────
function testTransactionAtomicity(): void {
  withTempDb((path) => {
    const opened = openSgentDb(path)
    const sess = opened.sessions.create({ projectId: DEFAULT_PROJECT_ID, title: 'tx' })
    try {
      opened.db.transaction(() => {
        opened.messages.append({ sessionId: sess.id, turn: 1, ord: 0, role: 'user', content: [{ type: 'text', text: 'a' }] })
        throw new Error('boom')
      })
      assert(false, 'transaction should have thrown')
    } catch {
      // expected
    }
    eq(opened.messages.countForSession(sess.id), 0, 'thrown transaction rolls back')

    // Successful transaction commits all writes
    opened.db.transaction(() => {
      opened.messages.append({ sessionId: sess.id, turn: 1, ord: 0, role: 'user', content: [{ type: 'text', text: 'a' }] })
      opened.messages.append({ sessionId: sess.id, turn: 1, ord: 1, role: 'assistant', content: [{ type: 'text', text: 'b' }] })
    })
    eq(opened.messages.countForSession(sess.id), 2, 'committed transaction visible')
    opened.db.close()
  })
}

async function main(): Promise<void> {
  console.log('Phase 13 (DB) smoke')
  const tests: Array<[string, () => void]> = [
    ['migrationFresh', testMigrationFresh],
    ['pragmas', testPragmas],
    ['bootstrapNoSettings', testBootstrapWithoutSettingsTable],
    ['seeding', testSeeding],
    ['projectRepo', testProjectRepo],
    ['sessionRepoCrud', testSessionRepoCrud],
    ['messageRepo', testMessageRepoOrdering],
    ['cascadeDelete', testCascadeDelete],
    ['rules', testRules],
    ['settings', testSettings],
    ['paramNormalization', testParamNormalization],
    ['restartResume', testRestartResume],
    ['txAtomicity', testTransactionAtomicity],
  ]
  for (const [name, fn] of tests) {
    process.stdout.write(`\n[${name}] `)
    try {
      fn()
    } catch (err) {
      failed++
      process.stdout.write(`\n✗ ${name} threw: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  }
  console.log(`\n\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n[smoke fatal]', err)
  process.exit(1)
})
