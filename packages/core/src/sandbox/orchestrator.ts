import Docker from 'dockerode'
import type { SandboxContext } from '../types.js'
import { createReadFileStateCache } from '../tools/sandbox/read-file-state.js'
import { SandboxRpcClientImpl } from './rpc-client.js'

const DEFAULT_IMAGE = process.env['SGENT_SANDBOX_IMAGE'] ?? 'sgent-sandbox:local'
const READY_POLL_INTERVAL_MS = 250
const READY_MAX_ATTEMPTS = 40 // 10s total

export interface OrchestratorOptions {
  image?: string
  memoryBytes?: number
  cpus?: number
}

interface ContainerSession {
  containerId: string
  hostPort: number
  ctx: SandboxContext
}

export class SandboxOrchestrator {
  private docker = new Docker()
  private sessions = new Map<string, ContainerSession>()
  private readonly image: string
  private readonly memoryBytes: number
  private readonly nanoCpus: number

  constructor(opts: OrchestratorOptions = {}) {
    this.image = opts.image ?? DEFAULT_IMAGE
    this.memoryBytes = opts.memoryBytes ?? 2 * 1024 * 1024 * 1024
    this.nanoCpus = (opts.cpus ?? 2) * 1_000_000_000
  }

  /** Sweep any leaked sgent-managed containers (from a prior crashed orchestrator). */
  async cleanupStale(): Promise<number> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: ['sgent.managed=true'] },
    })
    let removed = 0
    for (const info of containers) {
      try {
        const c = this.docker.getContainer(info.Id)
        if (info.State === 'running') {
          await c.stop({ t: 1 }).catch(() => undefined)
        }
        await c.remove({ force: true })
        removed++
      } catch {
        // best effort
      }
    }
    return removed
  }

  async startSession(sessionId: string): Promise<SandboxContext> {
    const ac = new AbortController()

    const container = await this.docker.createContainer({
      Image: this.image,
      name: `sgent-${sessionId}`,
      Labels: {
        'sgent.managed': 'true',
        'sgent.session': sessionId,
        'sgent.created': new Date().toISOString(),
      },
      ExposedPorts: { '7700/tcp': {} },
      HostConfig: {
        // Empty HostPort tells Docker to pick a free port on the host
        PortBindings: { '7700/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
        Memory: this.memoryBytes,
        NanoCpus: this.nanoCpus,
        SecurityOpt: ['no-new-privileges'],
        // CapDrop ALL is too aggressive (would break apt-installed binaries);
        // start with default capability set, tighten in v0.3 hardening pass
      },
    })

    try {
      await container.start()
      const info = await container.inspect()
      const portInfo = info.NetworkSettings.Ports['7700/tcp']
      const portStr = portInfo && portInfo[0] ? portInfo[0].HostPort : null
      const hostPort = portStr ? parseInt(portStr, 10) : NaN
      if (!hostPort || Number.isNaN(hostPort)) {
        throw new Error('container did not expose RPC port')
      }

      const rpcClient = await this.waitForRpc('127.0.0.1', hostPort)

      const ctx: SandboxContext = {
        type: 'sandbox-rpc',
        rpcClient,
        abortSignal: ac.signal,
        readFileStateCache: createReadFileStateCache(),
      }

      this.sessions.set(sessionId, { containerId: container.id, hostPort, ctx })
      return ctx
    } catch (err) {
      // Cleanup on failure so we don't leak the container
      try {
        await container.stop({ t: 1 }).catch(() => undefined)
        await container.remove({ force: true })
      } catch {
        // best effort
      }
      throw err
    }
  }

  async endSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId)
    if (!s) return
    s.ctx.rpcClient?.close()
    const c = this.docker.getContainer(s.containerId)
    try {
      await c.stop({ t: 5 })
    } catch {
      // may already be stopped
    }
    try {
      await c.remove({ force: true })
    } catch {
      // best effort
    }
    this.sessions.delete(sessionId)
  }

  /** For introspection — returns the host port a session is reachable on. */
  getHostPort(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.hostPort
  }

  /** For introspection — list active session IDs. */
  activeSessions(): string[] {
    return [...this.sessions.keys()]
  }

  private async waitForRpc(host: string, port: number): Promise<SandboxRpcClientImpl> {
    let lastErr: unknown
    for (let i = 0; i < READY_MAX_ATTEMPTS; i++) {
      try {
        return await SandboxRpcClientImpl.connect(host, port, 1_000)
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS))
      }
    }
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr)
    throw new Error(`RPC agent at ${host}:${port} did not become ready: ${reason}`)
  }
}
