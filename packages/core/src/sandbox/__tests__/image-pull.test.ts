import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { PassThrough } from 'node:stream'
import { SandboxImageError, SandboxOrchestrator } from '../orchestrator.js'

// v1.0 phase 29: a fresh `docker compose up` has no sandbox image yet; boot
// pulls it, and a failed pull stops startup with a readable reason.

type ProgressEvent = { id?: string; status?: string; progressDetail?: { current?: number; total?: number } }

function fakeDocker(opts: { present?: boolean; inspectError?: string; pullError?: string; streamError?: string; events?: ProgressEvent[] }) {
  const calls: string[] = []
  const docker = {
    getImage: (name: string) => ({
      inspect: async () => {
        calls.push(`inspect:${name}`)
        if (opts.inspectError) throw new Error(opts.inspectError)
        if (!opts.present) throw new Error(`(HTTP code 404) no such image - No such image: ${name}`)
        return { Id: 'sha:1' }
      },
    }),
    pull: async (name: string) => {
      calls.push(`pull:${name}`)
      if (opts.pullError) throw new Error(opts.pullError)
      return new PassThrough()
    },
    modem: {
      followProgress: (_s: unknown, done: (e: Error | null) => void, onProgress: (e: ProgressEvent) => void) => {
        for (const e of opts.events ?? []) onProgress(e)
        setTimeout(() => done(opts.streamError ? new Error(opts.streamError) : null), 0)
      },
    },
  }
  return { docker, calls }
}

describe('sandbox image auto-pull', () => {
  const logs: string[] = []
  const log = console.log
  beforeEach(() => {
    logs.length = 0
    console.log = (...a: unknown[]) => { logs.push(a.join(' ')) }
  })
  afterEach(() => { console.log = log })

  const orch = (d: ReturnType<typeof fakeDocker>) =>
    new SandboxOrchestrator({ image: 'ghcr.io/x/sgent-sandbox:1.0.0', docker: d.docker as never, instanceId: 't' })

  it('does nothing when the image is present', async () => {
    const d = fakeDocker({ present: true })
    expect(await orch(d).ensureImage()).toBe('present')
    expect(d.calls).toEqual(['inspect:ghcr.io/x/sgent-sandbox:1.0.0'])
    expect(logs).toEqual([])
  })

  it('pulls a missing image and says so', async () => {
    const d = fakeDocker({ events: [{ id: 'l1', status: 'Downloading', progressDetail: { current: 5e6, total: 1e8 } }] })
    expect(await orch(d).ensureImage()).toBe('pulled')
    expect(d.calls).toEqual(['inspect:ghcr.io/x/sgent-sandbox:1.0.0', 'pull:ghcr.io/x/sgent-sandbox:1.0.0'])
    expect(logs[0]).toContain('not found locally; pulling')
    expect(logs.at(-1)).toMatch(/pulled ghcr.io\/x\/sgent-sandbox:1.0.0 in \d+ s/)
  })

  it('a failed pull (request or stream) is a SandboxImageError naming the image and the local-build way out', async () => {
    for (const o of [{ pullError: 'manifest unknown' }, { streamError: 'unauthorized: authentication required' }]) {
      const err = await orch(fakeDocker(o)).ensureImage().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SandboxImageError)
      const msg = (err as Error).message
      expect(msg).toContain('ghcr.io/x/sgent-sandbox:1.0.0')
      expect(msg).toContain(o.pullError ?? o.streamError)
      expect(msg).toContain('make build-sandbox')
    }
  })

  it('Docker being down is not mistaken for a missing image', async () => {
    const d = fakeDocker({ inspectError: 'connect ENOENT /var/run/docker.sock' })
    const err = await orch(d).ensureImage().catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(SandboxImageError)
    expect(d.calls).toEqual(['inspect:ghcr.io/x/sgent-sandbox:1.0.0'])
  })

  it('boot pulls before warming the pool, and stops on a failed pull', async () => {
    const d = fakeDocker({ pullError: 'manifest unknown' })
    const o = new SandboxOrchestrator({ image: 'img:x', docker: d.docker as never, instanceId: 't', poolSize: 0 })
    await expect(o.boot('/tmp/sgent-never-written')).rejects.toBeInstanceOf(SandboxImageError)
  })
})
