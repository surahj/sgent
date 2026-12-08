import Database from 'better-sqlite3'

/**
 * Thin DB abstraction. The driver itself is synchronous (better-sqlite3 /
 * bun:sqlite both are). Caller code never imports the underlying lib.
 *
 * v0.3 ships better-sqlite3 only. A bun:sqlite driver slots in here when
 * Bun is installed: see openDb() factory.
 */
export interface Db {
  exec(sql: string): void
  prepare<TParams extends unknown[] = unknown[], TRow = unknown>(sql: string): Stmt<TParams, TRow>
  transaction<T>(fn: () => T): T
  close(): void
  /** Best-effort path of the underlying file. ':memory:' for in-memory. */
  readonly path: string
}

export interface Stmt<TParams extends unknown[], TRow> {
  run(...params: TParams): { changes: number; lastInsertRowid: number }
  get(...params: TParams): TRow | undefined
  all(...params: TParams): TRow[]
}

/**
 * Normalize a single value the user passed in. better-sqlite3 doesn't accept
 * boolean params (forwards it literally and breaks). Coerce to int.
 */
function normalizeParam(v: unknown): unknown {
  if (typeof v === 'boolean') return v ? 1 : 0
  return v
}

class BetterSqliteDb implements Db {
  readonly path: string
  private readonly db: Database.Database

  constructor(path: string, readonly = false) {
    this.path = path
    if (readonly) {
      // For tools that inspect a live server's DB: no writes, no journal-mode change.
      this.db = new Database(path, { readonly: true, fileMustExist: true })
      this.db.pragma('busy_timeout = 5000')
      return
    }
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('busy_timeout = 5000')
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  prepare<TParams extends unknown[] = unknown[], TRow = unknown>(sql: string): Stmt<TParams, TRow> {
    const s = this.db.prepare(sql)
    return {
      run(...params: TParams) {
        const normalized = params.map(normalizeParam) as unknown[]
        // better-sqlite3 typings on .run/.get/.all accept BindParameters;
        // we hand them raw and trust the SQL.
        const r = (s.run as (...a: unknown[]) => Database.RunResult)(...normalized)
        const id = typeof r.lastInsertRowid === 'bigint' ? Number(r.lastInsertRowid) : r.lastInsertRowid
        if (!Number.isSafeInteger(id)) {
          throw new Error(`lastInsertRowid out of safe-integer range: ${id}`)
        }
        return { changes: r.changes, lastInsertRowid: id }
      },
      get(...params: TParams) {
        const normalized = params.map(normalizeParam) as unknown[]
        return (s.get as (...a: unknown[]) => unknown)(...normalized) as TRow | undefined
      },
      all(...params: TParams) {
        const normalized = params.map(normalizeParam) as unknown[]
        return (s.all as (...a: unknown[]) => unknown[])(...normalized) as TRow[]
      },
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
  }

  close(): void {
    this.db.close()
  }
}

/**
 * Open a database. Auto-selects bun:sqlite when running under Bun
 * (placeholder — implementation lives behind a dynamic import gate added in
 * a follow-up); falls through to better-sqlite3 otherwise.
 */
export function openDb(path: string, opts: { readonly?: boolean } = {}): Db {
  // bun:sqlite gating goes here once Bun is part of the toolchain.
  return new BetterSqliteDb(path, opts.readonly ?? false)
}
