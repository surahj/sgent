import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SandboxContext } from '../../types.js'
import { SandboxOrchestrator } from '../orchestrator.js'
import { findOrphanVolumes, formatBytes, removeVolumes, type VolumeDocker } from '../volumes.js'

// v1.0 phase 27: the workspace volume is the only copy of /workspace, so
// sleeping, migrating and in-memory teardown must keep it, and deleting a
// session must remove it whether or not the session is loaded.

const SID = '11111111-2222-4333-8444-555555555555'
const ctx = (): SandboxContext => ({ type: 'fake-fs', fakeFs: new Map(), abortSignal: new AbortController().signal })

function fakeDocker(opts: { image?: string; current?: string; volumes?: string[] } = {}) {
  const log: string[] = []
  const volumes = new Set(opts.volumes ?? [`sgent-ws-${SID}`])
  let containerExists = true
  const docker = {
    getContainer: (id: string) => ({
      inspect: async () => {
        if (!containerExists) throw new Error('(HTTP code 404) no such container')
        return { Id: 'cid', Image: opts.image ?? 'sha:old', State: { Status: 'running' } }
      },
      stop: async () => { log.push(`stop:${id}`) },
      remove: async (o?: { v?: boolean }) => {
        log.push(`remove:${id}${o?.v ? ':v' : ''}`)
        containerExists = false
      },
    }),
    getImage: () => ({ inspect: async () => ({ Id: opts.current ?? 'sha:new' }) }),
    getVolume: (name: string) => ({
      inspect: async () => {
        if (!volumes.has(name)) throw new Error('no such volume')
        return { Name: name }
      },
      remove: async () => {
        if (!volumes.delete(name)) throw new Error('(HTTP code 404) no such volume')
        log.push(`removeVolume:${name}`)
      },
    }),
    createVolume: async (o: unknown) => { log.push(`createVolume:${JSON.stringify(o)}`) },
    createContainer: async () => { throw new Error('stop here') },
  }
  return { docker, log, volumes }
}

function fakeRepo(status = 'idle', snapshotPath: string | null = null) {
  const row = { status, snapshotPath, hibernatedAt: null as number | null, containerId: null as string | null }
  return {
    row,
    repo: {
      get: () => ({ ...row }),
      setStatus: (_: string, s: string) => { row.status = s },
      setHibernatedAt: (_: string, at: number | null) => { row.hibernatedAt = at },
      setSnapshotPath: (_: string, p: string | null) => { row.snapshotPath = p },
      setContainerId: (_: string, c: string | null) => { row.containerId = c },
      count: () => 1,
      snapshotPaths: () => (row.snapshotPath ? [row.snapshotPath] : []),
    },
  }
}

type Internals = {
  docker: unknown
  sessions: Map<string, { containerId: string; ctx: SandboxContext }>
  startSession(id: string): Promise<SandboxContext>
  hibernator: { stop(): void; lastWake: { source: string } | null } | null
}

describe('SandboxOrchestrator workspace volumes', () => {
  let dir: string
  const [log, warn] = [console.log, console.warn]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-vol-'))
    console.log = console.warn = () => {}
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    console.log = log
    console.warn = warn
  })

  async function make(status = 'idle', snapshotPath: string | null = null, dockerOpts = {}) {
    const r = fakeRepo(status, snapshotPath)
    const o = new SandboxOrchestrator({ poolSize: 0, idleMs: 60_000, sessionRepo: r.repo as never, snapshotDir: join(dir, 'snapshots') })
    const i = o as unknown as Internals
    const d = fakeDocker(dockerOpts)
    i.docker = d.docker
    await o.boot(dir)
    i.hibernator!.stop()
    ;(i.hibernator as unknown as { opts: { docker: unknown } }).opts.docker = d.docker
    return { o, i, d, r }
  }

  it('migrates a stale-image container by replacing it on the same volume, and fires the restored listener', async () => {
    const { o, i, d } = await make()
    const fresh = ctx()
    i.startSession = async (id) => {
      i.sessions.set(id, { containerId: 'new', ctx: fresh })
      return fresh
    }
    const restored: string[] = []
    o.onSessionRestored((id) => restored.push(id))
    expect(await o.ensureContainer(SID)).toBe(fresh)
    expect(d.log).toEqual([`stop:cid`, `remove:cid`]) // container only; volume untouched
    expect(d.volumes.has(`sgent-ws-${SID}`)).toBe(true)
    expect(restored).toEqual([SID])
    expect(i.hibernator!.lastWake?.source).toBe('volume')
  })

  it('endSession tears down the container but keeps the volume', async () => {
    const { o, i, d } = await make()
    i.sessions.set(SID, { containerId: 'c1', ctx: ctx() })
    await o.endSession(SID)
    expect(d.log).toEqual(['stop:c1', 'remove:c1'])
    expect(d.volumes.has(`sgent-ws-${SID}`)).toBe(true)
  })

  // The leak: endSession returned early for sessions not loaded in memory,
  // so deleting a sleeping session never removed its volume.
  it('destroySession removes container, volume and legacy snapshot of a session that is not loaded', async () => {
    const legacy = join(dir, 'elsewhere.tgz')
    const conventional = join(dir, 'snapshots', `${SID}.tgz`)
    const { o, d } = await make('hibernated')
    writeFileSync(legacy, 'x')
    rmSync(join(dir, 'snapshots'), { recursive: true, force: true })
    mkdirSync(join(dir, 'snapshots'))
    writeFileSync(conventional, 'x')
    await o.destroySession(SID, legacy)
    expect(d.log).toEqual([`stop:sgent-${SID}`, `remove:sgent-${SID}`, `removeVolume:sgent-ws-${SID}`])
    expect(existsSync(legacy)).toBe(false)
    expect(existsSync(conventional)).toBe(false)
  })

  it('destroySession tolerates a session with nothing left to remove', async () => {
    const { o } = await make('idle', null, { volumes: [] })
    await expect(o.destroySession(SID)).resolves.toBeUndefined()
  })

  it('creates the workspace volume with labels before the container', async () => {
    const { o, d } = await make()
    await expect(o.startSession(SID)).rejects.toThrow('stop here')
    expect(d.log).toEqual([
      `createVolume:${JSON.stringify({ Name: `sgent-ws-${SID}`, Labels: { 'sgent.managed': 'true', 'sgent.session': SID, 'sgent.instance': o.instanceId } })}`,
    ])
  })

  it('removes unreferenced snapshot files at boot and keeps referenced ones', async () => {
    const snaps = join(dir, 'snapshots')
    mkdirSync(snaps)
    const referenced = join(snaps, `${SID}.tgz`)
    const orphan = join(snaps, '99999999-2222-4333-8444-555555555555.tgz')
    writeFileSync(referenced, 'x')
    writeFileSync(orphan, 'x')
    await make('hibernated', referenced)
    expect(readdirSync(snaps)).toEqual([`${SID}.tgz`])
  })
})

describe('orphan volume prune helpers', () => {
  const A = 'aaaaaaaa-0000-4000-8000-000000000000'
  const B = 'bbbbbbbb-0000-4000-8000-000000000000'

  function docker(names: string[], sizes: Record<string, number> = {}, failRemove: string[] = []) {
    const removed: string[] = []
    const d = {
      listVolumes: async () => ({ Volumes: names.map((Name) => ({ Name })), Warnings: [] }),
      df: async () => ({ Volumes: Object.entries(sizes).map(([Name, Size]) => ({ Name, UsageData: { Size } })) }),
      getVolume: (name: string) => ({
        remove: async () => {
          if (failRemove.includes(name)) throw new Error('volume is in use')
          removed.push(name)
        },
      }),
    } as unknown as VolumeDocker
    return { d, removed }
  }

  it('lists only sgent workspace volumes without a session, with sizes', async () => {
    const { d } = docker([`sgent-ws-${A}`, `sgent-ws-${B}`, 'sgent-ws-not-a-uuid', 'postgres-data'], { [`sgent-ws-${B}`]: 2048 })
    const orphans = await findOrphanVolumes(new Set([A]), d)
    expect(orphans).toEqual([{ name: `sgent-ws-${B}`, sessionId: B, size: 2048 }])
  })

  it('reports an unknown size as null', async () => {
    const { d } = docker([`sgent-ws-${B}`], { [`sgent-ws-${B}`]: -1 })
    expect((await findOrphanVolumes(new Set(), d))[0]!.size).toBeNull()
  })

  it('removes what it can and reports the rest', async () => {
    const { d, removed } = docker([], {}, [`sgent-ws-${B}`])
    const res = await removeVolumes([
      { name: `sgent-ws-${A}`, sessionId: A, size: null },
      { name: `sgent-ws-${B}`, sessionId: B, size: null },
    ], d)
    expect(removed).toEqual([`sgent-ws-${A}`])
    expect(res.failed).toEqual([[`sgent-ws-${B}`, 'volume is in use']])
  })

  it('formats sizes', () => {
    expect([formatBytes(null), formatBytes(512), formatBytes(1536), formatBytes(354 * 1024 * 1024)]).toEqual(['?', '512 B', '1.5 KB', '354 MB'])
  })
})
