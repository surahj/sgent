import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { type Db, openDb } from './driver.js'
import { migrate } from './migrations.js'
import { seed } from './seed.js'
import {
  MessageRepo,
  PermissionRuleRepo,
  ProjectRepo,
  SessionRepo,
  SettingsRepo,
} from './repo.js'

export { openDb } from './driver.js'
export type { Db, Stmt } from './driver.js'
export { migrate, CURRENT_SCHEMA_VERSION } from './migrations.js'
export { seed, DEFAULT_PROJECT_ID, DEFAULT_PRICING, DEFAULT_RULES } from './seed.js'
export * from './repo.js'

export interface OpenedDb {
  db: Db
  projects: ProjectRepo
  sessions: SessionRepo
  messages: MessageRepo
  rules: PermissionRuleRepo
  settings: SettingsRepo
  /** Schema version migration moved through (`from`) and ended at (`to`). */
  migration: { from: number; to: number }
}

/**
 * One-stop boot: ensure parent dir exists, open the DB, run migrations,
 * seed defaults, and return the repos. Idempotent: safe on every start.
 */
export function openSgentDb(path: string): OpenedDb {
  if (path !== ':memory:') {
    try {
      mkdirSync(dirname(path), { recursive: true })
    } catch {
      // best effort — driver will surface a real error if the path is bad
    }
  }
  const db = openDb(path)
  const migration = migrate(db)
  seed(db)
  return {
    db,
    projects: new ProjectRepo(db),
    sessions: new SessionRepo(db),
    messages: new MessageRepo(db),
    rules: new PermissionRuleRepo(db),
    settings: new SettingsRepo(db),
    migration,
  }
}
