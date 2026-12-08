import { createReadStream, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import Docker from 'dockerode'
import type { SessionRepo } from '../db/repo.js'

export interface HibernatorOptions {
  docker: Docker
  repo: SessionRepo
  idleMs: number
  /**
   * Where pre-v1.0 snapshot files live. Sleep no longer writes any; a
   * session still holding one has it consumed on its next wake.
   */
  snapshotDir: string
  /** Called after a session is successfully hibernated (container removed). */
  onHibernated?: (sessionId: string) => void
}

interface TrackedSession {
  containerId: string
  lastActivityAt: number
}

/** Name of the Docker volume holding a session's /workspace. */
export const workspaceVolumeName = (sessionId: string): string => `sgent-ws-${sessionId}`

/** How a wake found the session's workspace (logged, and returned for tests). */
export type WakeSource =
  | 'volume'                  // the normal case: the volume outlived the container
  | 'volume+legacy-discarded' // volume had the data; the old snapshot was redundant
  | 'legacy-snapshot'         // volume was gone; unpacked the old snapshot
  | 'empty'                   // nothing to restore from

/**
 * Manages workspace hibernation: idle detection → remove the container →
 * start a new one on the same volume on demand.
 *
 * The session's named volume (`sgent-ws-<id>`) is the only copy of
 * /workspace: removing a container never deletes named volumes, so sleep is
 * a container removal and wake a container create. No snapshot files.
 *
 * Callers must call trackActivity(sessionId) on every user interaction so
 * the idle timer resets correctly.
 */
export class Hibernator {
  private tracked = new Map<string, TrackedSession>()
  /** sessionId → in-progress restore Promise (shared by concurrent callers) */
  private restoring = new Map<string, Promise<void>>()
  private timer: NodeJS.Timeout | null = null
  /** Last wake's source — for tests and diagnostics. */
  lastWake: { sessionId: string; source: WakeSource } | null = null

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
   * Put a session to sleep: stop and remove its container, keep its volume.
   * Marks the session hibernated in the DB once the container is gone.
   */
  async hibernate(sessionId: string, containerId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const container = this.opts.docker.getContainer(containerId)
    await container.stop({ t: 5 }).catch(() => undefined)
    try {
      // No `v: true`: that would delete anonymous volumes; named ones are
      // never removed with the container either way.
      await container.remove({ force: true })
    } catch (err) {
      // The caller decides what a missing container means (tick untracks it);
      // don't mark a session hibernated whose container may still be running.
      return { ok: false, reason: `remove failed: ${err instanceof Error ? err.message : String(err)}` }
    }

    this.opts.repo.setHibernatedAt(sessionId, Date.now())
    this.opts.repo.setStatus(sessionId, 'hibernated')

    this.tracked.delete(sessionId)
    this.opts.onHibernated?.(sessionId)
    return { ok: true }
  }

  /**
   * Wake a hibernated session: start a container on its volume.
   * Concurrent calls for the same session share a single Promise.
   * Returns the container id of the new container.
   */
  async restore(sessionId: string, startContainer: () => Promise<{ containerId: string }>): Promise<string> {
    // Share in-progress restores
    const existing = this.restoring.get(sessionId)
    let resolvedId = ''

    if (!existing) {
      const p = this._doRestore(sessionId, startContainer).then((id) => {
        resolvedId = id
        this.restoring.delete(sessionId)
      }, (err: unknown) => {
        this.restoring.delete(sessionId)
        throw err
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
    const started = Date.now()
    const row = this.opts.repo.get(sessionId)
    const legacy = row?.snapshotPath && existsSync(row.snapshotPath) ? row.snapshotPath : null
    // Must be checked before the container starts: starting it creates the volume.
    const hadVolume = await this.volumeExists(sessionId)

    const { containerId } = await startContainer()
    const container = this.opts.docker.getContainer(containerId)

    let source: WakeSource
    if (legacy && hadVolume && await this.workspaceHasFiles(container)) {
      source = 'volume+legacy-discarded'
    } else if (legacy) {
      // Pre-v1.0 sleep wrote a snapshot; its volume is gone (or empty).
      // Docker's putArchive takes both gzipped and plain tar.
      const stream = createReadStream(legacy)
      try {
        await container.putArchive(stream, { path: '/' })
      } finally {
        stream.destroy()
      }
      source = 'legacy-snapshot'
    } else if (hadVolume) {
      source = 'volume'
    } else {
      source = 'empty'
      console.warn(`[hibernation] session ${sessionId} had no workspace volume and no snapshot; woke with an empty /workspace`)
    }

    if (legacy) {
      try { unlinkSync(legacy) } catch { /* best effort */ }
    }
    if (row?.snapshotPath) this.opts.repo.setSnapshotPath(sessionId, null)
    this.opts.repo.setHibernatedAt(sessionId, null)
    this.opts.repo.setStatus(sessionId, 'idle')
    this.opts.repo.setContainerId(sessionId, containerId)

    // Re-register in idle tracker
    this.track(sessionId, containerId)

    console.log(`[hibernation] woke ${sessionId} in ${Date.now() - started} ms (${source})`)
    this.lastWake = { sessionId, source }
    return containerId
  }

  private async volumeExists(sessionId: string): Promise<boolean> {
    try {
      await this.opts.docker.getVolume(workspaceVolumeName(sessionId)).inspect()
      return true
    } catch {
      return false
    }
  }

  /** True if the container's /workspace has at least one entry. */
  private async workspaceHasFiles(container: Docker.Container): Promise<boolean> {
    try {
      const exec = await container.exec({
        Cmd: ['sh', '-c', '[ -n "$(ls -A /workspace 2>/dev/null)" ]'],
        AttachStdout: false,
        AttachStderr: false,
      })
      await new Promise<void>((resolve, reject) => {
        exec.start({}, (err: Error | null, stream?: NodeJS.ReadableStream) => {
          if (err) return reject(err)
          if (!stream) return resolve()
          stream.on('end', () => resolve())
          stream.on('error', reject)
          stream.resume()
        })
      })
      // exec.start can resolve before the process exits; poll briefly.
      for (let i = 0; i < 20; i++) {
        const info = await exec.inspect()
        if (!info.Running) return info.ExitCode === 0
        await new Promise((r) => setTimeout(r, 50))
      }
      return false
    } catch {
      // Can't tell: treat as empty so the legacy snapshot is unpacked (it
      // overwrites matching paths; nothing in the volume is deleted).
      return false
    }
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
      // the backend restarted): retrying can't help.
      if (/no such container/i.test(reason)) {
        this.untrack(sessionId)
        console.warn(`[hibernate] session ${sessionId}: container ${containerId.slice(0, 12)} is gone; no longer tracking it`)
        continue
      }
      // Retry after another idle period, not on the next 30s tick.
      const entry = this.tracked.get(sessionId)
      if (entry) entry.lastActivityAt = Date.now()
      console.warn(`[hibernate] session ${sessionId} stays awake: ${reason}`)
    }
  }
}

/** `<session uuid>.tgz` (or `.tar`, before snapshots were gzipped). */
const SNAPSHOT_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(tgz|tar)$/

/**
 * Delete snapshot files no session row references (pre-v1.0 leftovers and
 * leaks). Refuses to run when the DB has no sessions at all — an empty or
 * replaced DB must not wipe the only copy of anyone's workspace.
 * Returns the deleted file names.
 */
export function removeUnreferencedSnapshots(repo: SessionRepo, snapshotDir: string): string[] {
  if (!existsSync(snapshotDir)) return []
  if (repo.count() === 0) return []
  const referenced = new Set(repo.snapshotPaths().map((p) => join(p)))
  const removed: string[] = []
  for (const name of readdirSync(snapshotDir)) {
    // Only files Sgent wrote: SGENT_SNAPSHOT_DIR may point at a shared folder.
    if (!SNAPSHOT_NAME_RE.test(name)) continue
    const full = join(snapshotDir, name)
    if (referenced.has(full)) continue
    // Rows may hold the path relative to the server's cwd; compare by name too.
    if ([...referenced].some((p) => p.endsWith(`/${name}`) || p === name)) continue
    try {
      unlinkSync(full)
      removed.push(name)
    } catch { /* best effort */ }
  }
  return removed
}
