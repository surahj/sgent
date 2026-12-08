import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import Docker from 'dockerode'

export interface WarmContainer {
  id: string
  /** Published RPC port; 0 in network mode. */
  hostPort: number
}

export interface PoolOptions {
  size: number
  image: string
  instanceId: string
  /** Join this Docker network instead of publishing ports (network mode). */
  network?: string | undefined
  docker: Docker
  memoryBytes: number
  nanoCpus: number
}

/**
 * Maintains a pool of pre-warmed Docker containers (image loaded, RPC agent
 * running on tmpfs /workspace). On acquire(), the caller gets a container id
 * and host port; pool refills in the background.
 *
 * Warm containers use a tmpfs /workspace mount — they can't be used directly
 * as session containers (which need a named volume). acquire() returns a warm
 * container that the orchestrator then replaces with a session-bound one;
 * the value is that image layers are cached, cutting cold-start time.
 *
 * When size=0 the pool is disabled and acquire() always returns undefined.
 */
export class ContainerPool {
  private warm: WarmContainer[] = []
  private refilling = false
  private stopped = false

  constructor(private readonly opts: PoolOptions) {}

  /** Eagerly fill the pool to `size`. Called once at server start. */
  async start(): Promise<void> {
    if (this.opts.size === 0) return
    await this.refill()
  }

  /** Kill all warm containers and stop background refill. */
  async stop(): Promise<void> {
    this.stopped = true
    const toKill = this.warm.splice(0)
    await Promise.all(toKill.map((w) => this.killWarm(w)))
  }

  /**
   * Pop one warm container off the pool. Triggers a background refill.
   * Returns undefined when the pool is disabled (size=0) or empty (caller
   * must do a cold start).
   */
  acquire(): WarmContainer | undefined {
    if (this.opts.size === 0) return undefined
    const w = this.warm.pop()
    // Kick off refill regardless of whether we popped something
    void this.scheduleRefill()
    return w
  }

  /** Status snapshot for health/metrics. */
  status(): { warm: number; capacity: number } {
    return { warm: this.warm.length, capacity: this.opts.size }
  }

  private async scheduleRefill(): Promise<void> {
    if (this.refilling || this.stopped) return
    if (this.warm.length >= this.opts.size) return
    this.refilling = true
    try {
      await this.refill()
    } finally {
      this.refilling = false
      // If more acquires happened during refill, schedule another pass
      if (!this.stopped && this.warm.length < this.opts.size) {
        void this.scheduleRefill()
      }
    }
  }

  private async refill(): Promise<void> {
    while (!this.stopped && this.warm.length < this.opts.size) {
      try {
        const w = await this.startWarm()
        if (!this.stopped) {
          this.warm.push(w)
        } else {
          await this.killWarm(w)
        }
      } catch {
        // Warm start failed (image pull, Docker error) — back off and stop
        // trying; a cold start will handle session creation instead.
        break
      }
    }
  }

  private async startWarm(): Promise<WarmContainer> {
    const docker = this.opts.docker
    const name = `sgent-warm-${randomBytes(4).toString('hex')}`
    const network = this.opts.network

    const container = await docker.createContainer({
      Image: this.opts.image,
      name,
      Labels: {
        'sgent.managed': 'true',
        'sgent.role': 'warm',
        'sgent.instance': this.opts.instanceId,
      },
      // Warm containers are never connected to, only replaced; the token
      // just lets their RPC agent start, and nobody else drive it.
      Env: [`SGENT_RPC_TOKEN=${randomBytes(32).toString('hex')}`, ...(network ? ['RPC_HOST=0.0.0.0'] : [])],
      ...(network ? {} : { ExposedPorts: { '7700/tcp': {} } }),
      HostConfig: {
        ...(network
          ? { NetworkMode: network }
          : { PortBindings: { '7700/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] } }),
        Memory: this.opts.memoryBytes,
        NanoCpus: this.opts.nanoCpus,
        SecurityOpt: ['no-new-privileges'],
        // tmpfs for /workspace — warm containers don't do real work
        Tmpfs: { '/workspace': 'rw,noexec,nosuid,size=64m' },
      },
    })

    try {
      await container.start()
      if (network) return { id: container.id, hostPort: 0 }
      const info = await container.inspect()
      const portInfo = info.NetworkSettings.Ports['7700/tcp']
      const portStr = portInfo?.[0]?.HostPort
      const hostPort = portStr ? parseInt(portStr, 10) : NaN
      if (!hostPort || Number.isNaN(hostPort)) {
        throw new Error('warm container did not expose RPC port')
      }
      return { id: container.id, hostPort }
    } catch (err) {
      try {
        await container.stop({ t: 1 }).catch(() => undefined)
        await container.remove({ force: true })
      } catch {
        // best effort
      }
      throw err
    }
  }

  private async killWarm(w: WarmContainer): Promise<void> {
    try {
      const c = this.opts.docker.getContainer(w.id)
      await c.stop({ t: 1 }).catch(() => undefined)
      await c.remove({ force: true })
    } catch {
      // best effort
    }
  }
}

// ─── Instance ID ─────────────────────────────────────────────────────────────

/**
 * Stable random ID for this server process, persisted to disk so restarts
 * reuse the same ID (important for cleanupStale label matching).
 */
export function resolveInstanceId(dataDir: string): string {
  const path = join(dataDir, 'instance.id')
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    const id = randomBytes(4).toString('hex')
    try {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(path, id, 'utf8')
    } catch {
      // best effort — use ephemeral id this run
    }
    return id
  }
}
