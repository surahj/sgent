/**
 * List (and with CONFIRM=1, remove) workspace volumes whose session is no
 * longer in the database. Dry run by default.
 *
 *   make prune-sandboxes             # list orphans and their sizes
 *   make prune-sandboxes CONFIRM=1   # remove them
 *
 * Reads the DB read-only, so it is safe next to a live server. Refuses to run
 * against a DB with no sessions: an empty or replaced DB would make every
 * workspace look orphaned.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findOrphanVolumes, formatBytes, openDb, removeVolumes, SessionRepo, type VolumeDocker } from '@sgent/core'

export async function prune(
  env: Record<string, string | undefined> = process.env,
  docker?: VolumeDocker,
  log: (line: string) => void = console.log,
): Promise<number> {
  const dataDir = env['SGENT_DATA_DIR'] ?? 'data'
  const dbPath = env['SGENT_DB'] ?? `${dataDir}/sgent.db`
  const confirm = env['CONFIRM'] === '1'

  let ids: string[]
  try {
    const db = openDb(dbPath, { readonly: true })
    try {
      ids = new SessionRepo(db).ids()
    } finally {
      db.close()
    }
  } catch (err) {
    log(`Cannot read ${dbPath}: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  if (ids.length === 0) {
    log(`${dbPath} has no sessions — refusing to treat every workspace volume as orphaned.`)
    return 1
  }

  // Volumes labelled with another backend's id (e.g. a Compose stack on the
  // same Docker) are left alone. Read, never create: no file means this
  // backend never labelled anything, so only unlabelled volumes qualify.
  let instanceId: string | undefined
  try {
    instanceId = readFileSync(join(dataDir, 'instance.id'), 'utf8').trim() || undefined
  } catch { /* none yet */ }

  const orphans = await findOrphanVolumes(new Set(ids), docker, instanceId)
  if (orphans.length === 0) {
    log(`No orphaned workspace volumes (${ids.length} sessions in ${dbPath}).`)
    return 0
  }
  const total = orphans.reduce((n, o) => n + (o.size ?? 0), 0)
  log(`${orphans.length} workspace volume(s) without a session in ${dbPath}:`)
  for (const o of orphans) log(`  ${o.name}  ${formatBytes(o.size)}`)
  log(`  total ${formatBytes(total)}`)

  if (!confirm) {
    log('Dry run — nothing removed. Run `make prune-sandboxes CONFIRM=1` to remove them.')
    return 0
  }
  const { removed, failed } = await removeVolumes(orphans, docker)
  log(`Removed ${removed.length} volume(s).`)
  for (const [name, reason] of failed) log(`  could not remove ${name}: ${reason}`)
  return failed.length > 0 ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prune().then((code) => process.exit(code), (err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
