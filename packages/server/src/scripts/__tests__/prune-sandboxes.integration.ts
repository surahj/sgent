// Runs under Node's test runner, not Bun: better-sqlite3 does not load in Bun.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { openSgentDb, type VolumeDocker } from '@sgent/core'
import { prune } from '../prune-sandboxes.js'

function fakeDocker(volumeNames: string[]) {
  const removed: string[] = []
  let listed = 0
  const docker = {
    listVolumes: async () => (listed++, { Volumes: volumeNames.map((Name) => ({ Name })), Warnings: [] }),
    df: async () => ({ Volumes: volumeNames.map((Name) => ({ Name, UsageData: { Size: 1024 * 1024 } })) }),
    getVolume: (name: string) => ({ remove: async () => { removed.push(name) } }),
  } as unknown as VolumeDocker
  return { docker, removed, listed: () => listed }
}

describe('make prune-sandboxes', () => {
  let dir: string
  let dbPath: string
  let lines: string[]
  const log = (l: string) => { lines.push(l) }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-prune-'))
    dbPath = join(dir, 'sgent.db')
    lines = []
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function withSessions(n: number): string[] {
    const { db, sessions } = openSgentDb(dbPath)
    const ids = Array.from({ length: n }, (_, i) =>
      sessions.create({ projectId: 'default', title: `s${i}`, state: { permissionMode: 'default', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, lastEventId: 0 } }).id)
    db.close()
    return ids
  }

  const ORPHAN = 'sgent-ws-deadbeef-0000-4000-8000-000000000000'

  it('dry run lists orphans and removes nothing', async () => {
    const [live] = withSessions(1)
    const d = fakeDocker([`sgent-ws-${live}`, ORPHAN, 'unrelated'])
    assert.equal(await prune({ SGENT_DB: dbPath }, d.docker, log), 0)
    assert.deepEqual(d.removed, [])
    assert.ok(lines.some((l) => l.includes(ORPHAN) && l.includes('1.0 MB')))
    assert.ok(!lines.some((l) => l.includes(`sgent-ws-${live}`)))
    assert.ok(lines.some((l) => l.includes('Dry run')))
  })

  it('CONFIRM=1 removes only orphans', async () => {
    const [live] = withSessions(1)
    const d = fakeDocker([`sgent-ws-${live}`, ORPHAN, 'unrelated'])
    assert.equal(await prune({ SGENT_DB: dbPath, CONFIRM: '1' }, d.docker, log), 0)
    assert.deepEqual(d.removed, [ORPHAN])
  })

  it('refuses when the DB has no sessions, without looking at Docker', async () => {
    openSgentDb(dbPath).db.close() // schema, no sessions
    const d = fakeDocker([ORPHAN])
    assert.equal(await prune({ SGENT_DB: dbPath, CONFIRM: '1' }, d.docker, log), 1)
    assert.equal(d.listed(), 0)
    assert.deepEqual(d.removed, [])
  })

  it('fails cleanly when the DB does not exist (and does not create it)', async () => {
    const d = fakeDocker([ORPHAN])
    assert.equal(await prune({ SGENT_DB: join(dir, 'missing.db') }, d.docker, log), 1)
    assert.equal(d.listed(), 0)
  })

  it('reads sessions beyond the 1000-row list() limit', async () => {
    const { db, sessions } = openSgentDb(dbPath)
    const state = { permissionMode: 'default' as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, lastEventId: 0 }
    const ids = db.transaction(() => Array.from({ length: 1001 }, (_, i) => sessions.create({ projectId: 'default', title: `s${i}`, state }).id))
    db.close()
    const d = fakeDocker(ids.map((id) => `sgent-ws-${id}`))
    assert.equal(await prune({ SGENT_DB: dbPath, CONFIRM: '1' }, d.docker, log), 0)
    assert.deepEqual(d.removed, [])
  })
})
