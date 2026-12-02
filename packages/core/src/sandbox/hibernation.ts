import { createWriteStream, createReadStream, existsSync, statSync, unlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import Docker from 'dockerode'
import type { SessionRepo } from '../db/repo.js'

export interface HibernatorOptions {
  docker: Docker
  repo: SessionRepo
  idleMs: number
  snapshotDir: string
  /** Cap on the compressed snapshot. */
  maxSnapshotBytes: number
  /** Called after a session is successfully hibernated (container killed). */
  onHibernated?: (sessionId: string) => void
}

interface TrackedSession {
  containerId: string
  lastActivityAt: number
}

/**
 * Manages workspace hibernation: idle detection → snapshot /workspace →
 * kill container → restore on demand.
 *
 * Callers must call trackActivity(sessionId) on every user interaction so
 * the idle timer resets correctly.
 */
export class Hibernator {
  private tracked = new Map<string, TrackedSession>()
  /** sessionId → in-progress restore Promise (shared by concurrent callers) */
  private restoring = new Map<string, Promise<void>>()
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly opts: HibernatorOptions) {}

  /** Start the 30s idle-check loop. */
  start(): void {
    if (this.opts.idleMs === 0) return
    this.timer = setInterval(() => { void this.tick() }, 30_000)
    // Allow the process to exit even if the timer is still running
    if (this.timer.unref) this.timer.unref()
  }

  /** Stop the idle-check loop. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Register (or update) a session in the idle tracker. */
  track(sessionId: string, containerId: string): void {
    this.tracked.set(sessionId, { containerId, lastActivityAt: Date.now() })
  }

  /** Reset the idle clock for a session. Call on every user message / PTY data. */
  trackActivity(sessionId: string): void {
    const entry = this.tracked.get(sessionId)
    if (entry) entry.lastActivityAt = Date.now()
  }

  /** Remove a session from the idle tracker (e.g. on delete). */
  untrack(sessionId: string): void {
    this.tracked.delete(sessionId)
    this.restoring.delete(sessionId)
  }

  /**
   * Snapshot /workspace to disk and kill the container.
   * Marks session status='hibernated' in the DB on success.
   * If the snapshot exceeds maxSnapshotBytes, aborts cleanly (container stays alive).
   */
  async hibernate(sessionId: string, containerId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    mkdirSync(this.opts.snapshotDir, { recursive: true })
    const snapPath = join(this.opts.snapshotDir, `${sessionId}.tgz`)

    // Stream /workspace out of the container as a tar archive
    const container = this.opts.docker.getContainer(containerId)
    let archiveStream: NodeJS.ReadableStream
    try {
      archiveStream = await container.getArchive({ path: '/workspace' })
    } catch (err) {
      return { ok: false, reason: `getArchive failed: ${err instanceof Error ? err.message : String(err)}` }
    }

    // gzip, then write to disk, enforcing the cap on compressed bytes. Raw
    // tar made any JS project (node_modules: 350–520 MB seen) exceed the old
    // 100 MB cap, so those sessions never hibernated — or moved off an
    // outdated sandbox image. Level 1 shrinks node_modules ~3× at low CPU
    // cost; Docker's putArchive accepts gzipped tar, and still takes the
    // uncompressed snapshots written before this.
    let bytesWritten = 0
    const cap = this.opts.maxSnapshotBytes
    let capExceeded = false

    const writeStream = createWriteStream(snapPath)
    try {
      await pipeline(
        archiveStream,
        createGzip({ level: 1 }),
        async function* (source) {
          for await (const chunk of source as AsyncIterable<Buffer>) {
            bytesWritten += chunk.length
            if (bytesWritten > cap) {
              capExceeded = true
              return // stop the generator → pipeline errors out with ERR_STREAM_PREMATURE_CLOSE
            }
            yield chunk
          }
        },
        writeStream,
      )
    } catch {
      // pipeline throws when we abort early; clean up the partial file
      try { unlinkSync(snapPath) } catch { /* best effort */ }
      if (capExceeded) {
        return { ok: false, reason: `snapshot exceeded ${cap} bytes` }
      }
      return { ok: false, reason: 'snapshot write failed' }
    }
    // Returning from the generator does not always make pipeline() throw —
    // if the over-cap chunk was the last one, it resolves. Never commit a
    // truncated snapshot: the container is deleted right after.
    if (capExceeded) {
      try { unlinkSync(snapPath) } catch { /* best effort */ }
      return { ok: false, reason: `snapshot exceeded ${cap} bytes` }
    }

    // Persist the snapshot path then kill the container
    this.opts.repo.setSnapshotPath(sessionId, snapPath, Date.now())
    this.opts.repo.setStatus(sessionId, 'hibernated')

    try {
      await container.stop({ t: 5 }).catch(() => undefined)
      await container.remove({ force: true })
    } catch {
      // Container may already be gone; snapshot is on disk, status set — OK
    }

    this.tracked.delete(sessionId)
    this.opts.onHibernated?.(sessionId)
    return { ok: true }
  }

  /**
   * Restore a hibernated session by piping the snapshot into a fresh container.
   * Concurrent calls for the same session share a single Promise.
   * Returns the container id of the restored container.
   */
  async restore(sessionId: string, startContainer: () => Promise<{ containerId: string }>): Promise<string> {
    // Share in-progress restores
    const existing = this.restoring.get(sessionId)
    let resolvedId = ''

    if (!existing) {
      const p = this._doRestore(sessionId, startContainer).then((id) => {
        resolvedId = id
        this.restoring.delete(sessionId)
      })
      // Store the shared promise; resolve the returned id separately
      this.restoring.set(sessionId, p)
      await p
    } else {
      await existing
    }

    // After restore, the container id was written to the DB by _doRestore
    const row = this.opts.repo.get(sessionId)
    return row?.containerId ?? resolvedId
  }

  private async _doRestore(
    sessionId: string,
    startContainer: () => Promise<{ containerId: string }>,
  ): Promise<string> {
    const row = this.opts.repo.get(sessionId)
    const snapPath = row?.snapshotPath
    if (!snapPath || !existsSync(snapPath)) {
      throw new Error(`no snapshot found for session ${sessionId}`)
    }

    const { containerId } = await startContainer()

    // Stream snapshot into the container's /workspace
    const container = this.opts.docker.getContainer(containerId)
    const snapStream = createReadStream(snapPath)
    await container.putArchive(snapStream, { path: '/' })

    // Update DB
    this.opts.repo.setSnapshotPath(sessionId, null)
    this.opts.repo.setStatus(sessionId, 'idle')
    this.opts.repo.setContainerId(sessionId, containerId)
    // The live container is the workspace now; a stale snapshot only costs
    // disk (hundreds of MB for a JS project). The next hibernation writes a new one.
    snapStream.destroy()
    try { unlinkSync(snapPath) } catch { /* best effort */ }

    // Re-register in idle tracker
    this.track(sessionId, containerId)

    return containerId
  }

  private async tick(): Promise<void> {
    if (this.opts.idleMs === 0) return
    const now = Date.now()
    // Collect sessions that have been idle past the threshold
    const toHibernate: Array<{ sessionId: string; containerId: string }> = []
    for (const [sessionId, entry] of this.tracked) {
      if (now - entry.lastActivityAt >= this.opts.idleMs) {
        toHibernate.push({ sessionId, containerId: entry.containerId })
      }
    }
    // Hibernate serially to avoid I/O spikes
    for (const { sessionId, containerId } of toHibernate) {
      let reason: string
      try {
        const res = await this.hibernate(sessionId, containerId)
        if (res.ok) continue
        reason = res.reason
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err)
      }
      // The container is already gone (removed elsewhere, or replaced while
      // the backend restarted): nothing to snapshot, and retrying can't help.
      if (/no such container/i.test(reason)) {
        this.untrack(sessionId)
        console.warn(`[hibernate] session ${sessionId}: container ${containerId.slice(0, 12)} is gone; no longer tracking it`)
        continue
      }
      // Failed (typically: workspace over the snapshot cap).
      // Retry after another idle period, not on the next 30s tick — each
      // attempt streams up to maxSnapshotBytes of tar out of Docker.
      const entry = this.tracked.get(sessionId)
      if (entry) entry.lastActivityAt = Date.now()
      console.warn(`[hibernate] session ${sessionId} stays awake: ${reason}`)
    }
  }

  /** Return the snapshot file size in bytes, or undefined if none. */
  snapshotSize(sessionId: string): number | undefined {
    const row = this.opts.repo.get(sessionId)
    if (!row?.snapshotPath || !existsSync(row.snapshotPath)) return undefined
    try {
      return statSync(row.snapshotPath).size
    } catch {
      return undefined
    }
  }
}
