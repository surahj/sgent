import type { Db } from './driver.js'
import { SCHEMA_V1 } from './schema.js'

export const CURRENT_SCHEMA_VERSION = 1

interface Migration {
  version: number
  description: string
  up: (db: Db) => void
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: 'initial v0.3 schema (settings, projects, sessions, messages, permission_rules)',
    up: (db) => {
      db.exec(SCHEMA_V1)
    },
  },
]

/**
 * Apply pending migrations. Idempotent — safe to call on every boot.
 *
 * Bootstrap (chicken/egg): `schema_version` lives in `settings`, which only
 * exists after migration v1 runs. So we probe `sqlite_master` first and
 * treat absence as version 0.
 */
export function migrate(db: Db): { from: number; to: number } {
  const settingsExists =
    db.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'",
    ).get() !== undefined

  let current = 0
  if (settingsExists) {
    const row = db.prepare<[], { value: string }>("SELECT value FROM settings WHERE key='schema_version'").get()
    current = row ? Number(row.value) : 0
  }

  const from = current
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    db.transaction(() => {
      m.up(db)
      // Bump schema_version atomically with the migration.
      db.prepare<[string]>(
        "INSERT INTO settings(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(String(m.version))
    })
    current = m.version
  }

  return { from, to: current }
}
