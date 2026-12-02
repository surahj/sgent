import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type Docker from 'dockerode'
import type { SessionRepo } from '../../db/repo.js'
import { Hibernator } from '../hibernation.js'

// Regression: a workspace over the snapshot cap (any Next.js app with
// node_modules) made hibernate() fail without throwing, so every 30s tick
// streamed up to maxSnapshotBytes of tar out of Docker and threw it away.

function fakeDocker(archiveBytes: number) {
  let archives = 0
  let stops = 0
  const docker = {
    getContainer: () => ({
      getArchive: async () => {
        archives++
        return Readable.from([Buffer.alloc(archiveBytes)])
      },
      stop: async () => { stops++ },
      remove: async () => {},
    }),
  } as unknown as Docker
  return { docker, archives: () => archives, stops: () => stops }
}

const fakeRepo = {
  setSnapshotPath: () => {},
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

  function make(archiveBytes: number, onHibernated?: (id: string) => void) {
    const d = fakeDocker(archiveBytes)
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
      getArchive: async () => Readable.from(Array.from({ length: 20 }, () => Buffer.alloc(10))),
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
})
