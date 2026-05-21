/**
 * Phase 13 integration smoke. Boots a SessionManager backed by SQLite,
 * sends a message, kills it, re-opens against the same DB file, and
 * confirms session + messages survived.
 *
 * Run with: pnpm --filter @sgent/server smoke:persist
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFakeFsRegistry,
  openSgentDb,
  SandboxOrchestrator,
  type CallModelOptions,
  type LLMProvider,
  type ModelEvent,
  type SandboxContext,
} from '@sgent/core'
import { SessionManager, type PersistenceDeps } from './sessions/manager.js'
import { SessionFanout } from './ws/fanout.js'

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

class MockProvider implements LLMProvider {
  readonly defaultModel = 'mock-model'
  constructor(private readonly script: (opts: CallModelOptions) => AsyncIterable<ModelEvent>) {}
  stream(opts: CallModelOptions): AsyncIterable<ModelEvent> {
    return this.script(opts)
  }
}

function helloProvider(text: string): MockProvider {
  return new MockProvider(async function* () {
    yield { type: 'text_delta', delta: text }
    yield { type: 'message_stop', usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0 } }
  })
}

function fakeCtxFactory(_id: string): Promise<SandboxContext> {
  return Promise.resolve({
    type: 'fake-fs',
    fakeFs: new Map(),
    abortSignal: new AbortController().signal,
  })
}

function buildManager(dbPath: string, providerText: string): { mgr: SessionManager; persistence: PersistenceDeps; close: () => void } {
  const opened = openSgentDb(dbPath)
  const persistence: PersistenceDeps = {
    db: opened.db,
    projects: opened.projects,
    sessions: opened.sessions,
    messages: opened.messages,
    rules: opened.rules,
  }
  const mgr = new SessionManager({
    fanout: new SessionFanout(),
    orchestrator: new SandboxOrchestrator(),
    provider: helloProvider(providerText),
    registry: createFakeFsRegistry(),
    persistence,
    ctxFactory: fakeCtxFactory,
  })
  mgr.boot()
  return { mgr, persistence, close: () => opened.db.close() }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, label = 'predicate'): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`waitFor timed out: ${label}`)
}

async function main(): Promise<void> {
  console.log('Phase 13 (persist) smoke')

  const dir = mkdtempSync(join(tmpdir(), 'sgent-persist-'))
  const dbPath = join(dir, 'sgent.db')

  try {
    // ── Boot 1: create a session, send a message, let the turn complete.
    process.stdout.write('\n[boot1-create] ')
    const { mgr: mgr1, persistence: p1, close: close1 } = buildManager(dbPath, 'hello there')
    const created = await mgr1.create('persist test')
    assert(created.id.length > 0, 'create returned id')

    const result = await mgr1.sendMessage(created.id, 'first prompt')
    eq(result.accepted, true, 'sendMessage accepted')
    await waitFor(() => !mgr1.isInFlight(created.id), 3000, 'turn completes')

    // Confirm DB has the messages
    const persistedMsgs = p1.messages.listForSession(created.id)
    assert(persistedMsgs.length >= 2, `at least 2 persisted messages (got ${persistedMsgs.length})`)
    eq(persistedMsgs[0]?.role, 'user', 'msg 0 role = user')
    eq(persistedMsgs[1]?.role, 'assistant', 'msg 1 role = assistant')

    const sessRow = p1.sessions.get(created.id)
    eq(sessRow?.title, 'persist test', 'session title persisted')
    eq(sessRow?.status, 'idle', 'session status idle after turn')
    assert((sessRow?.state.cost.input ?? 0) > 0, 'cost.input persisted')

    close1()

    // ── Boot 2: reopen against the same DB, verify resume semantics.
    process.stdout.write('\n[boot2-resume] ')
    const { mgr: mgr2, close: close2 } = buildManager(dbPath, 'second response')

    const list = await mgr2.list()
    eq(list.length, 1, 'list shows 1 session after restart')
    eq(list[0]?.id, created.id, 'same session id')
    eq(list[0]?.title, 'persist test', 'same title')

    const detail = await mgr2.get(created.id)
    assert(detail !== undefined, 'get returns the session')
    eq(detail?.messages.length, 2, 'messages restored from DB')
    eq(detail?.messages[0]?.role, 'user', 'restored msg 0 role')
    eq(detail?.messages[1]?.role, 'assistant', 'restored msg 1 role')

    // ── Send a follow-up; verify it appends rather than starting fresh.
    process.stdout.write('\n[boot2-followup] ')
    const r2 = await mgr2.sendMessage(created.id, 'follow up')
    eq(r2.accepted, true, 'follow-up accepted')
    await waitFor(() => !mgr2.isInFlight(created.id), 3000, 'follow-up completes')

    const detail2 = await mgr2.get(created.id)
    assert((detail2?.messages.length ?? 0) >= 4, `≥4 messages after follow-up (got ${detail2?.messages.length})`)

    // ── Delete cascades: messages gone, session row gone, list empty.
    process.stdout.write('\n[boot2-delete] ')
    eq(await mgr2.delete(created.id), true, 'delete returned true')
    eq(await mgr2.delete(created.id), false, 'delete twice -> false')
    eq((await mgr2.list()).length, 0, 'list empty after delete')

    close2()

    // ── Boot 3 confirms the deleted session is truly gone.
    process.stdout.write('\n[boot3-after-delete] ')
    const { mgr: mgr3, close: close3 } = buildManager(dbPath, 'unused')
    eq((await mgr3.list()).length, 0, 'list empty after restart post-delete')
    eq(await mgr3.get(created.id), undefined, 'get deleted session -> undefined')
    close3()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  console.log(`\n\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error('\n[smoke fatal]', err)
  process.exit(1)
})
