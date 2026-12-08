import Docker from 'dockerode'

/** Workspace volumes are named `sgent-ws-<session uuid>`. */
const VOLUME_RE = /^sgent-ws-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export interface OrphanVolume {
  name: string
  sessionId: string
  /** Bytes, or null when Docker doesn't report it. */
  size: number | null
}

export type VolumeDocker = Pick<Docker, 'listVolumes' | 'df' | 'getVolume'>

/**
 * Workspace volumes whose session id is not in `sessionIds`, with sizes when
 * Docker reports them. With `instanceId`, volumes labelled as another
 * backend's are skipped (their sessions live in that backend's DB);
 * unlabelled ones predate the label and count as this backend's.
 */
export async function findOrphanVolumes(
  sessionIds: Set<string>,
  docker: VolumeDocker = new Docker(),
  instanceId?: string,
): Promise<OrphanVolume[]> {
  const { Volumes } = await docker.listVolumes()
  const orphans: OrphanVolume[] = []
  for (const v of Volumes ?? []) {
    const m = VOLUME_RE.exec(v.Name)
    if (!m || sessionIds.has(m[1]!)) continue
    const owner = (v.Labels as Record<string, string> | null | undefined)?.['sgent.instance']
    if (owner !== undefined && owner !== instanceId) continue
    orphans.push({ name: v.Name, sessionId: m[1]!, size: null })
  }
  if (orphans.length === 0) return orphans
  try {
    // Sizes come from `docker system df -v`; a few seconds on a busy host.
    const df = (await docker.df()) as { Volumes?: Array<{ Name: string; UsageData?: { Size?: number } | null }> }
    const sizes = new Map((df.Volumes ?? []).map((v) => [v.Name, v.UsageData?.Size ?? -1]))
    for (const o of orphans) {
      const s = sizes.get(o.name)
      o.size = s !== undefined && s >= 0 ? s : null
    }
  } catch { /* sizes are informational */ }
  return orphans
}

export async function removeVolumes(
  orphans: OrphanVolume[],
  docker: VolumeDocker = new Docker(),
): Promise<{ removed: string[]; failed: Array<[string, string]> }> {
  const removed: string[] = []
  const failed: Array<[string, string]> = []
  for (const o of orphans) {
    try {
      await docker.getVolume(o.name).remove()
      removed.push(o.name)
    } catch (err) {
      failed.push([o.name, err instanceof Error ? err.message : String(err)])
    }
  }
  return { removed, failed }
}

export function formatBytes(n: number | null): string {
  if (n === null) return '?'
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`
}
