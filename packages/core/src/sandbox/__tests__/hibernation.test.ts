import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Docker from 'dockerode'
import type { SessionRepo } from '../../db/repo.js'
import { Hibernator, removeUnreferencedSnapshots } from '../hibernation.js'

// v1.0 phase 27: sleep removes the container and keeps the session's
// `sgent-ws-<id>` volume; wake starts a container on it. Snapshot files are
// only read (once) for sessions put to sleep before this.

interface FakeDockerOpts {
  /** Volumes that exist before the wake. */
  volumes?: string[]
  /** Exit code of the "is /workspace non-empty" probe (0 = has files). */
  probeExit?: number
  removeError?: string
}

function fakeDocker(o: FakeDockerOpts = {}) {
  const log: string[] = []
  const volumes = new Set(o.volumes ?? [])
  const docker = {
    getContainer: (id: string) => ({
      getArchive: async () => { log.push(`getArchive:${id}`); throw new Error('must not archive') },
      stop: async () => { log.push(`stop:${id}`) },
      remove: async (opts?: { v?: boolean }) => {
        if (o.removeError) throw new Error(o.removeError)
        log.push(`remove:${id}${opts?.v ? ':v' : ''}`)
      },
      putArchive: async (stream: NodeJS.ReadableStream) => {
        for await (const _ of stream) { /* drain, like Docker */ }
        log.push(`putArchive:${id}`)
      },
      exec: async () => ({
        start: (_: unknown, cb: (err: Error | null) => void) => cb(null),
        inspect: async () => ({ Running: false, ExitCode: o.probeExit ?? 0 }),
      }),
    }),
    getVolume: (name: string) => ({
      inspect: async () => {
        if (!volumes.has(name)) throw new Error(`(HTTP code 404) no such volume - get ${name}: no such volume`)
        return { Name: name }
      },
      remove: async () => { log.push(`removeVolume:${name}`) },
    }),
  } as unknown as Docker
  return { docker, log }
}

interface Row { status: string; snapshotPath: string | null; hibernatedAt: number | null; containerId: string | null }

function fakeRepo(initial: Partial<Row> = {}) {
  const row: Row = { status: 'idle', snapshotPath: null, hibernatedAt: null, containerId: null, ...initial }
  const repo = {
    get: () => ({ ...row }),
    setStatus: (_: string, s: string) => { row.status = s },
    setHibernatedAt: (_: string, at: number | null) => { row.hibernatedAt = at },
    setSnapshotPath: (_: string, p: string | null, at: number | null = null) => { row.snapshotPath = p; row.hibernatedAt = at },
    setContainerId: (_: string, c: string | null) => { row.containerId = c },
  } as unknown as SessionRepo
  return { repo, row }
}

type Internals = { tick(): Promise<void>; tracked: Map<string, { lastActivityAt: number }>; restoring: Map<string, unknown> }

describe('Hibernator sleep', () => {
  let dir: string
  const [warn, log] = [console.warn, console.log]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-hib-unit-'))
    console.warn = console.log = () => {}
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    console.warn = warn
    console.log = log
  })

  function make(o: FakeDockerOpts = {}, onHibernated?: (id: string) => void) {
    const d = fakeDocker(o)
    const r = fakeRepo()
    const h = new Hibernator({ docker: d.docker, repo: r.repo, idleMs: 1_000, snapshotDir: dir, onHibernated })
    const internals = h as unknown as Internals
    h.track('s1', 'c1')
    internals.tracked.get('s1')!.lastActivityAt = Date.now() - 5_000 // idle
    return { h, d, r, internals }
  }

  it('removes the container, keeps the volume and writes no snapshot', async () => {
    const hibernated: string[] = []
    const before = Date.now()
    const { d, r, internals } = make({}, (id) => hibernated.push(id))
    await internals.tick()
    expect(d.log).toEqual(['stop:c1', 'remove:c1']) // no archive, no `v: true`, no volume removal
    expect(readdirSync(dir)).toEqual([])
    expect(r.row.status).toBe('hibernated')
    expect(r.row.hibernatedAt).toBeGreaterThanOrEqual(before)
    expect(r.row.snapshotPath).toBeNull()
    expect(hibernated).toEqual(['s1'])
    expect(internals.tracked.has('s1')).toBe(false)
  })

  it('stops tracking a session whose container no longer exists, without marking it asleep', async () => {
    const { r, internals } = make({ removeError: '(HTTP code 404) no such container - No such container: c1' })
    await internals.tick()
    expect(internals.tracked.has('s1')).toBe(false)
    expect(r.row.status).toBe('idle')
  })

  it('keeps a session awake, and backs off an idle period, when removal fails', async () => {
    const { h, r, internals } = make({ removeError: 'conflict: something is wrong' })
    const res = await h.hibernate('s1', 'c1')
    expect(res.ok).toBe(false)
    expect(r.row.status).toBe('idle')
    await internals.tick()
    expect(internals.tracked.has('s1')).toBe(true)
    expect(Date.now() - internals.tracked.get('s1')!.lastActivityAt).toBeLessThan(1_000)
  })
})

describe('Hibernator wake', () => {
  let dir: string
  const [warn, log] = [console.warn, console.log]
  let warnings: string[] = []
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-hib-unit-'))
    warnings = []
    console.warn = (...a: unknown[]) => { warnings.push(a.join(' ')) }
    console.log = () => {}
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    console.warn = warn
    console.log = log
  })

  function make(o: FakeDockerOpts, legacy: boolean) {
    const d = fakeDocker(o)
    const snap = join(dir, 's1.tgz')
    if (legacy) writeFileSync(snap, 'tar bytes')
    const r = fakeRepo({ status: 'hibernated', hibernatedAt: 123, snapshotPath: legacy ? snap : null, containerId: 'c1' })
    const h = new Hibernator({ docker: d.docker, repo: r.repo, idleMs: 1_000, snapshotDir: dir })
    const starts: string[] = []
    const wake = () => h.restore('s1', async () => (starts.push('c2'), { containerId: 'c2' }))
    return { h, d, r, snap, starts, wake }
  }

  it('starts a container on the existing volume without unpacking anything', async () => {
    const m = make({ volumes: ['sgent-ws-s1'] }, false)
    expect(await m.wake()).toBe('c2')
    expect(m.d.log).toEqual([])
    expect(m.h.lastWake).toEqual({ sessionId: 's1', source: 'volume' })
    expect(m.r.row).toEqual({ status: 'idle', snapshotPath: null, hibernatedAt: null, containerId: 'c2' })
    expect((m.h as unknown as Internals).tracked.has('s1')).toBe(true)
  })

  it('deletes a legacy snapshot when the volume already has the workspace', async () => {
    const m = make({ volumes: ['sgent-ws-s1'], probeExit: 0 }, true)
    await m.wake()
    expect(m.d.log).toEqual([]) // no putArchive
    expect(existsSync(m.snap)).toBe(false)
    expect(m.r.row.snapshotPath).toBeNull()
    expect(m.h.lastWake?.source).toBe('volume+legacy-discarded')
  })

  it('unpacks a legacy snapshot when its volume is gone, then deletes it', async () => {
    const m = make({}, true)
    await m.wake()
    expect(m.d.log).toEqual(['putArchive:c2'])
    expect(existsSync(m.snap)).toBe(false)
    expect(m.r.row.snapshotPath).toBeNull()
    expect(m.h.lastWake?.source).toBe('legacy-snapshot')
  })

  it('unpacks a legacy snapshot when the volume exists but is empty', async () => {
    const m = make({ volumes: ['sgent-ws-s1'], probeExit: 1 }, true)
    await m.wake()
    expect(m.d.log).toEqual(['putArchive:c2'])
    expect(m.h.lastWake?.source).toBe('legacy-snapshot')
  })

  it('wakes with an empty workspace, and says so, when there is neither', async () => {
    const m = make({}, false)
    expect(await m.wake()).toBe('c2')
    expect(m.h.lastWake?.source).toBe('empty')
    expect(warnings.some((w) => w.includes('s1') && w.includes('empty'))).toBe(true)
    expect(m.r.row.status).toBe('idle')
  })

  it('shares one wake between concurrent callers', async () => {
    const m = make({ volumes: ['sgent-ws-s1'] }, false)
    await Promise.all([m.wake(), m.wake()])
    expect(m.starts).toEqual(['c2'])
  })

  // A failed wake used to stay in the shared-promise map, so every later
  // attempt re-threw the first error instead of trying again.
  it('lets a later wake retry after a failed one', async () => {
    const m = make({ volumes: ['sgent-ws-s1'] }, false)
    await expect(m.h.restore('s1', async () => { throw new Error('docker down') })).rejects.toThrow('docker down')
    expect(await m.wake()).toBe('c2')
  })
})

describe('removeUnreferencedSnapshots', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sgent-snap-gc-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const repo = (count: number, paths: string[]) =>
    ({ count: () => count, snapshotPaths: () => paths }) as unknown as SessionRepo

  const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`

  it('deletes only snapshot files no session references', () => {
    const [kept, relative, orphan, stale] = [`${id(1)}.tgz`, `${id(2)}.tgz`, `${id(3)}.tgz`, `${id(4)}.tar`]
    for (const f of [kept, relative, orphan, stale]) writeFileSync(join(dir, f), 'x')
    const removed = removeUnreferencedSnapshots(repo(3, [join(dir, kept), `data/snapshots/${relative}`]), dir)
    expect(removed.sort()).toEqual([orphan, stale])
    expect(readdirSync(dir).sort()).toEqual([kept, relative])
  })

  // SGENT_SNAPSHOT_DIR may point at a shared folder.
  it('never touches files that are not named like snapshots', () => {
    for (const f of ['notes.txt', 'other.tgz', `${id(5)}.tgz.bak`]) writeFileSync(join(dir, f), 'x')
    expect(removeUnreferencedSnapshots(repo(1, []), dir)).toEqual([])
    expect(readdirSync(dir)).toHaveLength(3)
  })

  it('deletes nothing when the DB has no sessions', () => {
    writeFileSync(join(dir, `${id(6)}.tgz`), 'x')
    expect(removeUnreferencedSnapshots(repo(0, []), dir)).toEqual([])
    expect(readdirSync(dir)).toEqual([`${id(6)}.tgz`])
  })

  it('is a no-op when the snapshot directory does not exist', () => {
    expect(removeUnreferencedSnapshots(repo(1, []), join(dir, 'missing'))).toEqual([])
  })
})
