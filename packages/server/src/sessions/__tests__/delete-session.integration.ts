// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createFakeFsRegistry, openSgentDb, SandboxOrchestrator, type LLMProvider, type SandboxContext } from '@sgent/core'
import { SessionManager } from '../manager.js'
import { SessionFanout } from '../../ws/fanout.js'

// Regression (v1.0 phase 27): deleting a session only tore down its sandbox
// when the session was loaded with a live container. Sleeping sessions, and
// any not reopened since a backend restart, kept their workspace volume
// forever — 50 volumes for 35 sessions on 2026-12-02.

const silent: LLMProvider = { defaultModel: 'none', async *stream() { /* never called */ } }

function boot(dbPath: string) {
  const { db, projects, sessions, messages, rules } = openSgentDb(dbPath)
  const orchestrator = new SandboxOrchestrator()
  const destroyed: Array<[string, string | null | undefined]> = []
  orchestrator.destroySession = async (id, legacy) => { destroyed.push([id, legacy]) }
  const mgr = new SessionManager({
    fanout: new SessionFanout(),
    orchestrator,
    provider: silent,
    registry: createFakeFsRegistry(),
    persistence: { db, projects, sessions, messages, rules },
    ctxFactory: () => Promise.resolve<SandboxContext>({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal }),
  })
  mgr.boot()
  return { mgr, sessions, destroyed, close: () => db.close() }
}

describe('SessionManager.delete tears down the sandbox', () => {
  let dir: string
  let dbPath: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-delete-'))
    dbPath = join(dir, 'sgent.db')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('for a sleeping session that is not loaded, passing its legacy snapshot', async () => {
    const b0 = boot(dbPath)
    const { id } = await b0.mgr.create('sleepy')
    b0.sessions.setStatus(id, 'hibernated')
    b0.sessions.setSnapshotPath(id, '/data/snapshots/x.tgz', 1)
    b0.close()

    const b = boot(dbPath) // fresh process: nothing loaded
    assert.equal(await b.mgr.delete(id), true)
    assert.deepEqual(b.destroyed, [[id, '/data/snapshots/x.tgz']])
    b.close()
  })

  it('for a loaded session without a container yet', async () => {
    const b = boot(dbPath)
    const { id } = await b.mgr.create('fresh')
    assert.equal(await b.mgr.delete(id), true)
    assert.deepEqual(b.destroyed, [[id, null]])
    b.close()
  })

  it('not for a session that does not exist', async () => {
    const b = boot(dbPath)
    assert.equal(await b.mgr.delete('00000000-0000-4000-8000-000000000000'), false)
    assert.deepEqual(b.destroyed, [])
    b.close()
  })
})
