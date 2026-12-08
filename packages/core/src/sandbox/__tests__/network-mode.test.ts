import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxNetworkError, SandboxOrchestrator } from '../orchestrator.js'
import { ContainerPool } from '../pool.js'
import { findOrphanVolumes, type VolumeDocker } from '../volumes.js'

// v1.0 phase 28: with SGENT_SANDBOX_NETWORK set the backend runs in a
// container next to its sandboxes and reaches them by name; unset, it keeps
// publishing ports on 127.0.0.1. Containers and volumes carry the backend's
// instance id so two backends on one Docker leave each other alone.

const SID = '11111111-2222-4333-8444-555555555555'
const NET = 'sgent-sandboxes'
const ME = 'inst-me'
const tmpDirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'sgent-net-')); tmpDirs.push(d); return d }

type CreateOpts = {
  name: string
  Env?: string[]
  Labels?: Record<string, string>
  ExposedPorts?: Record<string, unknown>
  HostConfig: { NetworkMode?: string; PortBindings?: Record<string, unknown>; Binds?: string[]; Tmpfs?: unknown }
}

interface FakeContainer {
  name: string
  state: string
  labels: Record<string, string>
  /** Default: has an RPC token. */
  env?: string[]
  /** 'published' → ports bound; otherwise the network it joined. */
  mode: 'published' | string
}

function fakeDocker(opts: { networks?: string[]; containers?: FakeContainer[] } = {}) {
  const log: string[] = []
  const created: CreateOpts[] = []
  const volumes: Array<{ Name: string; Labels?: Record<string, string> }> = []
  const containers = new Map((opts.containers ?? []).map((c) => [c.name, c]))
  const networks = new Set(opts.networks ?? [])

  const inspectInfo = (c: FakeContainer) => ({
    Id: `id-${c.name}`,
    Image: 'sha:img',
    State: { Status: c.state },
    Config: { Labels: c.labels, Env: c.env ?? ['SGENT_RPC_TOKEN=tok-' + c.name] },
    NetworkSettings: c.mode === 'published'
      ? {
          IPAddress: '',
          Ports: { '7700/tcp': [{ HostPort: '49001' }], '3000/tcp': [{ HostPort: '49002' }] },
          Networks: { bridge: { IPAddress: '172.17.0.9' } },
        }
      : { IPAddress: '', Ports: {}, Networks: { [c.mode]: { IPAddress: '10.9.0.5' } } },
  })

  const handle = (key: string) => {
    const c = containers.get(key) ?? [...containers.values()].find((x) => `id-${x.name}` === key)
    return {
      id: key,
      inspect: async () => {
        if (!c) throw new Error('(HTTP code 404) no such container')
        return inspectInfo(c)
      },
      start: async () => { if (c) c.state = 'running' },
      exec: async () => ({ start: (_: unknown, cb: (e: Error | null) => void) => cb(null) }),
      stop: async () => { log.push(`stop:${key}`) },
      remove: async () => {
        log.push(`remove:${key}`)
        if (c) containers.delete(c.name)
      },
    }
  }

  const docker = {
    getNetwork: (name: string) => ({
      inspect: async () => {
        log.push(`network:${name}`)
        if (!networks.has(name)) throw new Error(`(HTTP code 404) no such network - network ${name} not found`)
        return { Name: name }
      },
    }),
    getContainer: handle,
    getImage: () => ({ inspect: async () => ({ Id: 'sha:img' }) }),
    createVolume: async (o: { Name: string; Labels?: Record<string, string> }) => { volumes.push(o) },
    createContainer: async (o: CreateOpts) => {
      created.push(o)
      containers.set(o.name, {
        name: o.name,
        state: 'created',
        labels: o.Labels ?? {},
        mode: o.HostConfig.NetworkMode ?? 'published',
      })
      return handle(o.name)
    },
    listContainers: async () => [...containers.values()].map((c) => ({
      Id: `id-${c.name}`, State: c.state, Labels: { 'sgent.managed': 'true', ...c.labels },
    })),
  }
  return { docker, log, created, volumes, containers }
}

type Internals = {
  waitForRpc(host: string, port: number, token?: string): Promise<unknown>
}

function make(network: string | undefined, d: ReturnType<typeof fakeDocker>) {
  const o = new SandboxOrchestrator({ poolSize: 0, idleMs: 0, sandboxNetwork: network, instanceId: ME, docker: d.docker as never })
  const dials: string[] = []
  const tokens: Array<string | undefined> = []
  ;(o as unknown as Internals).waitForRpc = async (host, port, token) => {
    dials.push(`${host}:${port}`)
    tokens.push(token)
    return { close() {} }
  }
  return { o, dials, tokens }
}

describe('sandbox network mode', () => {
  const [log, warn] = [console.log, console.warn]
  const savedEnv = process.env['SGENT_SANDBOX_NETWORK']
  beforeEach(() => {
    console.log = console.warn = () => {}
    delete process.env['SGENT_SANDBOX_NETWORK']
  })
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true })
    console.log = log
    console.warn = warn
    if (savedEnv === undefined) delete process.env['SGENT_SANDBOX_NETWORK']
    else process.env['SGENT_SANDBOX_NETWORK'] = savedEnv
  })

  describe('published mode (no network set)', () => {
    it('publishes RPC and 3000 on 127.0.0.1 and dials the published RPC port', async () => {
      const d = fakeDocker()
      const { o, dials } = make(undefined, d)
      await o.startSession(SID)
      const c = d.created[0]!
      expect(c.HostConfig.NetworkMode).toBeUndefined()
      expect(Object.keys(c.HostConfig.PortBindings ?? {})).toEqual(['7700/tcp', '3000/tcp'])
      expect(Object.keys(c.ExposedPorts ?? {})).toEqual(['7700/tcp', '3000/tcp'])
      expect(c.Env ?? []).not.toContain('RPC_HOST=0.0.0.0')
      expect(dials).toEqual(['127.0.0.1:49001'])
      expect(o.getHostPort(SID)).toBe(49001)
    })

    it('routes port 3000 via its published port and others via the bridge IP', async () => {
      const d = fakeDocker()
      const { o } = make(undefined, d)
      await o.startSession(SID)
      expect(o.getPreviewUpstream(SID, 3000)).toEqual({ host: '127.0.0.1', port: 49002, hostHeader: '127.0.0.1:49002' })
      expect(o.getPreviewUpstream(SID, 5173)).toEqual({ host: '172.17.0.9', port: 5173, hostHeader: '172.17.0.9:5173' })
      expect(o.getPreviewUpstream('not-loaded', 3000)).toBeUndefined()
    })

    it('boot does not look for a network', async () => {
      const d = fakeDocker({ networks: [] })
      const { o } = make(undefined, d)
      await o.boot(tmp())
      expect(d.log.filter((l) => l.startsWith('network:'))).toEqual([])
    })
  })

  describe('network mode', () => {
    it('joins the network, publishes nothing, binds RPC on all interfaces, dials by name', async () => {
      const d = fakeDocker({ networks: [NET] })
      const { o, dials } = make(NET, d)
      await o.startSession(SID)
      const c = d.created[0]!
      expect(c.HostConfig.NetworkMode).toBe(NET)
      expect(c.HostConfig.PortBindings).toBeUndefined()
      expect(c.ExposedPorts).toBeUndefined()
      expect(c.Env).toContain('RPC_HOST=0.0.0.0')
      expect(c.HostConfig.Binds).toEqual([`sgent-ws-${SID}:/workspace`])
      expect(dials).toEqual([`sgent-${SID}:7700`])
      expect(o.getHostPort(SID)).toBe(0)
    })

    it('routes any preview port by container name with a loopback Host header', async () => {
      const d = fakeDocker({ networks: [NET] })
      const { o } = make(NET, d)
      await o.startSession(SID)
      expect(o.getPreviewUpstream(SID, 3000)).toEqual({ host: `sgent-${SID}`, port: 3000, hostHeader: '127.0.0.1:3000' })
      expect(o.getPreviewUpstream(SID, 5173)).toEqual({ host: `sgent-${SID}`, port: 5173, hostHeader: '127.0.0.1:5173' })
    })

    it('reads the network from SGENT_SANDBOX_NETWORK', () => {
      process.env['SGENT_SANDBOX_NETWORK'] = NET
      expect(new SandboxOrchestrator({ instanceId: ME }).sandboxNetwork).toBe(NET)
      process.env['SGENT_SANDBOX_NETWORK'] = ''
      expect(new SandboxOrchestrator({ instanceId: ME }).sandboxNetwork).toBeUndefined()
    })

    it('boot fails with a readable error when the network does not exist', async () => {
      const d = fakeDocker({ networks: [] })
      const { o } = make(NET, d)
      const err = await o.boot(tmp()).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SandboxNetworkError)
      expect((err as Error).message).toContain(`SGENT_SANDBOX_NETWORK=${NET}`)
      expect((err as Error).message).toContain(`docker network create ${NET}`)
    })

    it('boot passes when the network exists', async () => {
      const d = fakeDocker({ networks: [NET] })
      const { o } = make(NET, d)
      await o.boot(tmp())
    })

    it('warm pool containers join the network without published ports', async () => {
      const d = fakeDocker({ networks: [NET] })
      const pool = new ContainerPool({ size: 1, image: 'img', instanceId: ME, network: NET, docker: d.docker as never, memoryBytes: 1, nanoCpus: 1 })
      await pool.start()
      const c = d.created[0]!
      expect(c.HostConfig.NetworkMode).toBe(NET)
      expect(c.HostConfig.PortBindings).toBeUndefined()
      expect(c.ExposedPorts).toBeUndefined()
      expect(c.Env).toContain('RPC_HOST=0.0.0.0')
      expect(pool.status().warm).toBe(1)
    })

    it('warm pool containers publish RPC in published mode', async () => {
      const d = fakeDocker()
      const pool = new ContainerPool({ size: 1, image: 'img', instanceId: ME, docker: d.docker as never, memoryBytes: 1, nanoCpus: 1 })
      await pool.start()
      expect(d.created[0]!.HostConfig.NetworkMode).toBeUndefined()
      expect(Object.keys(d.created[0]!.HostConfig.PortBindings ?? {})).toEqual(['7700/tcp'])
    })
  })

  describe('reconnect', () => {
    // Created by this backend for its current egress setup (published: 'host'; network mode, no proxy configured: 'filtered:none').
    const own = (mode: string, state = 'running'): FakeContainer =>
      ({ name: `sgent-${SID}`, state, labels: { 'sgent.session': SID, 'sgent.instance': ME, 'sgent.egress': mode === 'published' ? 'host' : 'filtered:none' }, mode })

    it('reattaches in published mode via the published RPC port', async () => {
      const d = fakeDocker({ containers: [own('published')] })
      const { o, dials, tokens } = make(undefined, d)
      expect(await o.reconnectExisting(SID)).not.toBeNull()
      expect(dials).toEqual(['127.0.0.1:49001'])
      expect(tokens).toEqual([`tok-sgent-${SID}`]) // the container's own token
      expect(o.getPreviewUpstream(SID, 3000)?.port).toBe(49002)
    })

    it('reattaches in network mode by container name', async () => {
      const d = fakeDocker({ networks: [NET], containers: [own(NET)] })
      const { o, dials } = make(NET, d)
      expect(await o.reconnectExisting(SID)).not.toBeNull()
      expect(dials).toEqual([`sgent-${SID}:7700`])
    })

    it('replaces its own container created in the other mode (its name would block a new one)', async () => {
      const d = fakeDocker({ networks: [NET], containers: [own('published')] })
      const { o, dials } = make(NET, d)
      expect(await o.reconnectExisting(SID)).toBeNull()
      expect(dials).toEqual([])
      expect(d.log).toContain(`remove:id-sgent-${SID}`)
      expect(d.containers.size).toBe(0)
    })

    it('replaces its own stopped container (Docker restarted) instead of failing on the name', async () => {
      const d = fakeDocker({ containers: [own('published', 'exited')] })
      const { o } = make(undefined, d)
      expect(await o.reconnectExisting(SID)).toBeNull()
      expect(d.containers.size).toBe(0)
      // The session can now get a fresh container on its volume.
      await o.ensureContainer(SID)
      expect(d.created.map((c) => c.name)).toEqual([`sgent-${SID}`])
    })

    it("never touches another instance's container", async () => {
      const foreign = { ...own('published'), labels: { 'sgent.session': SID, 'sgent.instance': 'inst-other' } }
      const d = fakeDocker({ containers: [foreign] })
      const { o, dials } = make(undefined, d)
      expect(await o.reconnectExisting(SID)).toBeNull()
      expect(dials).toEqual([])
      expect(d.log).toEqual([])
    })
  })

  describe('instance ownership', () => {
    it('labels session containers and workspace volumes with the instance id', async () => {
      const d = fakeDocker()
      const { o } = make(undefined, d)
      await o.startSession(SID)
      expect(d.created[0]!.Labels?.['sgent.instance']).toBe(ME)
      expect(d.volumes[0]!.Labels?.['sgent.instance']).toBe(ME)
    })

    it("cleanupStale sweeps its own and unlabelled orphans, keeps live sessions, skips other instances'", async () => {
      const c = (name: string, labels: Record<string, string>): FakeContainer => ({ name, state: 'running', labels, mode: 'published' })
      const d = fakeDocker({
        containers: [
          c('mine-orphan', { 'sgent.session': 'gone-1', 'sgent.instance': ME }),
          c('legacy-orphan', { 'sgent.session': 'gone-2' }),
          c('mine-warm', { 'sgent.role': 'warm', 'sgent.instance': ME }),
          c('mine-live', { 'sgent.session': 'live', 'sgent.instance': ME }),
          c('other-session', { 'sgent.session': 'theirs', 'sgent.instance': 'inst-other' }),
          c('other-warm', { 'sgent.role': 'warm', 'sgent.instance': 'inst-other' }),
        ],
      })
      const { o } = make(undefined, d)
      expect(await o.cleanupStale(new Set(['live']))).toBe(3)
      expect([...d.containers.keys()].sort()).toEqual(['mine-live', 'other-session', 'other-warm'])
    })

    it('resolves the instance id from dataDir before boot (cleanupStale runs first)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sgent-inst-'))
      try {
        const a = new SandboxOrchestrator({ dataDir: dir }).instanceId
        const b = new SandboxOrchestrator({ dataDir: dir }).instanceId
        expect(a).toMatch(/^[0-9a-f]{8}$/)
        expect(b).toBe(a)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("findOrphanVolumes skips volumes labelled for another instance", async () => {
      const vol = (id: string, inst?: string) => ({
        Name: `sgent-ws-${id}`,
        Labels: inst ? { 'sgent.instance': inst } : null,
      })
      const a = '00000000-0000-4000-8000-00000000000a'
      const b = '00000000-0000-4000-8000-00000000000b'
      const c = '00000000-0000-4000-8000-00000000000c'
      const docker = {
        listVolumes: async () => ({ Volumes: [vol(a, ME), vol(b, 'inst-other'), vol(c)] }),
        df: async () => ({ Volumes: [] }),
        getVolume: () => ({}),
      } as unknown as VolumeDocker
      expect((await findOrphanVolumes(new Set(), docker, ME)).map((o) => o.sessionId)).toEqual([a, c])
      // No instance id known: only unlabelled volumes qualify.
      expect((await findOrphanVolumes(new Set(), docker)).map((o) => o.sessionId)).toEqual([c])
    })
  })
})
