import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type Docker from 'dockerode'
import type { SessionRepo } from '../../db/repo.js'
import { Hibernator } from '../hibernation.js'

// Regression: a workspace over the snapshot cap (any Next.js app with
// node_modules) made hibernate() fail without throwing, so every 30s tick
// streamed up to maxSnapshotBytes of tar out of Docker and threw it away.

// Snapshots are gzipped and the cap counts compressed bytes, so test archives
// use random (incompressible) bytes unless a test wants compressible data.
function fakeDocker(archiveBytes: number, fill: 'random' | 'zeros' = 'random') {
  const archive = fill === 'random' ? randomBytes(archiveBytes) : Buffer.alloc(archiveBytes)
  let archives = 0
  let stops = 0
  const docker = {
    getContainer: () => ({
      getArchive: async () => {
        archives++
        return Readable.from([archive])
      },
      stop: async () => { stops++ },
      remove: async () => {},
    }),
  } as unknown as Docker
  return { docker, archives: () => archives, stops: () => stops }
}

const snapshotCalls: Array<[string, string | null, number | null | undefined]> = []
const fakeRepo = {
  setSnapshotPath: (id: string, p: string | null, at?: number | null) => { snapshotCalls.push([id, p, at]) },
  setStatus: () => {},
} as unknown as SessionRepo

type Internals = { tick(): Promise<void>; tracked: Map<string, { lastActivityAt: number }> }

describe('Hibernator idle tick', () => {
  let dir: string
  const warn = console.warn
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sgent-hib-unit-'))
    console.warn = () => {}
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    console.warn = warn
  })

  function make(archiveBytes: number, onHibernated?: (id: string) => void, fill: 'random' | 'zeros' = 'random') {
    const d = fakeDocker(archiveBytes, fill)
    const h = new Hibernator({ docker: d.docker, repo: fakeRepo, idleMs: 1_000, snapshotDir: dir, maxSnapshotBytes: 100, onHibernated })
    const internals = h as unknown as Internals
    h.track('s1', 'c1')
    internals.tracked.get('s1')!.lastActivityAt = Date.now() - 5_000 // idle
    return { h, d, internals }
  }

  it('backs off a full idle period after an over-cap snapshot instead of retrying every tick', async () => {
    const { d, internals } = make(1_000)
    await internals.tick()
    await internals.tick()
    await internals.tick()
    expect(d.archives()).toBe(1)
    expect(d.stops()).toBe(0) // container stays alive
    expect(internals.tracked.has('s1')).toBe(true)
  })

  it('retries once the idle period passes again', async () => {
    const { d, internals } = make(1_000)
    await internals.tick()
    internals.tracked.get('s1')!.lastActivityAt = Date.now() - 5_000
    await internals.tick()
    expect(d.archives()).toBe(2)
  })

  it('never commits a truncated snapshot when the over-cap chunk is the last one', async () => {
    const { h, d } = make(1_000)
    const res = await h.hibernate('s1', 'c1')
    expect(res.ok).toBe(false)
    expect(d.stops()).toBe(0)
    expect(existsSync(join(dir, 's1.tgz'))).toBe(false)
  })

  it('rejects an over-cap snapshot spread across many chunks', async () => {
    const { h, d } = make(0)
    ;(d.docker as unknown as { getContainer: () => unknown }).getContainer = () => ({
      getArchive: async () => Readable.from(Array.from({ length: 20 }, () => randomBytes(10))),
      stop: async () => { throw new Error('must not stop') },
      remove: async () => {},
    })
    const res = await h.hibernate('s1', 'c1')
    expect(res.ok).toBe(false)
    expect(existsSync(join(dir, 's1.tgz'))).toBe(false)
  })

  it('hibernates an under-cap workspace and notifies', async () => {
    const hibernated: string[] = []
    const { d, internals } = make(10, (id) => hibernated.push(id))
    await internals.tick()
    expect(d.stops()).toBe(1)
    expect(hibernated).toEqual(['s1'])
    expect(internals.tracked.has('s1')).toBe(false)
  })

  it('stops tracking a session whose container no longer exists', async () => {
    const { d, internals } = make(10)
    ;(d.docker as unknown as { getContainer: () => unknown }).getContainer = () => ({
      getArchive: async () => { throw new Error('(HTTP code 404) no such container - No such container: abc') },
    })
    await internals.tick()
    expect(internals.tracked.has('s1')).toBe(false)
  })

  it('writes a gzipped snapshot of the archive', async () => {
    const { h } = make(50)
    const res = await h.hibernate('s1', 'c1')
    expect(res.ok).toBe(true)
    const raw = readFileSync(join(dir, 's1.tgz'))
    expect(raw.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b])) // gzip magic
    expect(gunzipSync(raw).length).toBe(50)
  })

  // The point of compressing: node_modules-sized workspaces used to exceed
  // the cap uncompressed and never hibernate.
  it('applies the cap to compressed bytes, so compressible workspaces over it raw still fit', async () => {
    const { h } = make(1_000, undefined, 'zeros') // 10× the 100-byte cap, raw
    const res = await h.hibernate('s1', 'c1')
    expect(res.ok).toBe(true)
  })

  // hibernated_at stayed NULL: setSnapshotPath defaulted it and hibernate()
  // never passed a time.
  it('records when the session was hibernated', async () => {
    snapshotCalls.length = 0
    const before = Date.now()
    const { internals } = make(10)
    await internals.tick()
    const [, path, at] = snapshotCalls[0]!
    expect(path).toEndWith('s1.tgz')
    expect(at).toBeGreaterThanOrEqual(before)
  })

  it('restores into a new container and deletes the used snapshot', async () => {
    const { h } = make(50)
    expect((await h.hibernate('s1', 'c1')).ok).toBe(true)
    const snap = join(dir, 's1.tgz')
    const puts: string[] = []
    const repoState: Record<string, unknown> = { snapshotPath: snap }
    const restoring = new Hibernator({
      // Like Docker: the upload is read in full before putArchive resolves.
      docker: {
        getContainer: (id: string) => ({
          putArchive: async (stream: NodeJS.ReadableStream) => {
            for await (const _ of stream) { /* drain */ }
            puts.push(id)
          },
        }),
      } as unknown as Docker,
      repo: {
        get: () => ({ snapshotPath: repoState['snapshotPath'], containerId: repoState['containerId'] }),
        setSnapshotPath: (_: string, p: string | null) => { repoState['snapshotPath'] = p },
        setStatus: () => {},
        setContainerId: (_: string, c: string) => { repoState['containerId'] = c },
      } as unknown as SessionRepo,
      idleMs: 1_000, snapshotDir: dir, maxSnapshotBytes: 100,
    })
    const id = await restoring.restore('s1', async () => ({ containerId: 'c2' }))
    expect(id).toBe('c2')
    expect(puts).toEqual(['c2'])
    expect(existsSync(snap)).toBe(false)
  })
})
