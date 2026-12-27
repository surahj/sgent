import { randomUUID } from 'node:crypto'
import type { Db } from './driver.js'
import type { ContentBlock } from '../types.js'

// ─── Types ────────────────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'running' | 'hibernated' | 'error'
export type Role = 'user' | 'assistant' | 'tool'

export interface SessionState {
  permissionMode: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  lastEventId: number
  // Circuit breaker counters that survive hibernation. `loopHashes` is
  // intentionally per-turn and not persisted (would be misleading after a
  // restore on the new turn).
  circuitBreakers?: {
    compressionFailures: number
    retryFailures: Record<string, number>
  }
  // Container ports that have active preview routes in Caddy. Persisted so
  // routes can be replayed after a backend restart that preserves the container.
  previewPorts?: number[]
  // Dev servers that should be running. Lets the backend re-adopt a live one
  // after a restart (pid/ptyId) and start them again after a hibernation
  // restore. Added when a server is up; removed when stopped or given up on.
  devServers?: PersistedDevServer[]
}

export interface PersistedDevServer {
  name: string
  command: string
  cwd?: string
  /** Port hint originally passed to start_dev_server. */
  port?: number
  /** Last live instance. */
  pid: number
  ptyId: string
  livePort: number
}

export interface ProjectRow {
  id: string
  name: string
  createdAt: number
}

export interface SessionRow {
  id: string
  projectId: string
  title: string
  status: SessionStatus
  state: SessionState
  containerId: string | null
  snapshotPath: string | null
  createdAt: number
  updatedAt: number
  hibernatedAt: number | null
}

export interface MessageRow {
  id: string
  sessionId: string
  turn: number
  ord: number
  role: Role
  content: ContentBlock[]
  createdAt: number
}

export interface RuleRow {
  id: string
  scope: 'global' | 'session' | 'project'
  scopeId: string | null
  tool: string
  pattern: string | null
  decision: 'allow' | 'deny'
  createdAt: number
}

// ─── Default state factory ────────────────────────────────────────────────────

export function defaultSessionState(): SessionState {
  return {
    permissionMode: 'acceptEdits',
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    lastEventId: 0,
    circuitBreakers: { compressionFailures: 0, retryFailures: {} },
  }
}

// ─── Raw row shapes (DB-side, snake_case) ─────────────────────────────────────

interface ProjectRaw {
  id: string
  name: string
  created_at: number
}

interface SessionRaw {
  id: string
  project_id: string
  title: string
  status: SessionStatus
  state: string
  container_id: string | null
  snapshot_path: string | null
  created_at: number
  updated_at: number
  hibernated_at: number | null
}

interface MessageRaw {
  id: string
  session_id: string
  turn: number
  ord: number
  role: Role
  content: string
  created_at: number
}

interface RuleRaw {
  id: string
  scope: 'global' | 'session' | 'project'
  scope_id: string | null
  tool: string
  pattern: string | null
  decision: 'allow' | 'deny'
  created_at: number
}

// ─── Repos ────────────────────────────────────────────────────────────────────

export class ProjectRepo {
  constructor(private readonly db: Db) {}

  upsert(id: string, name: string, now = Date.now()): ProjectRow {
    this.db.prepare<[string, string, number]>(
      'INSERT OR IGNORE INTO projects(id, name, created_at) VALUES(?, ?, ?)',
    ).run(id, name, now)
    return this.get(id)!
  }

  get(id: string): ProjectRow | undefined {
    const row = this.db.prepare<[string], ProjectRaw>('SELECT * FROM projects WHERE id = ?').get(id)
    return row ? { id: row.id, name: row.name, createdAt: row.created_at } : undefined
  }

  list(): ProjectRow[] {
    return this.db
      .prepare<[], ProjectRaw>('SELECT * FROM projects ORDER BY created_at ASC')
      .all()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }))
  }
}

export class SessionRepo {
  constructor(private readonly db: Db) {}

  create(input: {
    projectId: string
    title: string
    state?: SessionState
    now?: number
  }): SessionRow {
    const id = randomUUID()
    const now = input.now ?? Date.now()
    const state = input.state ?? defaultSessionState()
    this.db.prepare<[string, string, string, SessionStatus, string, number, number]>(
      `INSERT INTO sessions(id, project_id, title, status, state, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.projectId, input.title, 'idle', JSON.stringify(state), now, now)
    return this.get(id)!
  }

  get(id: string): SessionRow | undefined {
    const row = this.db
      .prepare<[string], SessionRaw>('SELECT * FROM sessions WHERE id = ?')
      .get(id)
    return row ? this.fromRaw(row) : undefined
  }

  list(opts?: { projectId?: string; limit?: number }): SessionRow[] {
    const limit = opts?.limit ?? 1000
    if (opts?.projectId) {
      return this.db
        .prepare<[string, number], SessionRaw>(
          'SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?',
        )
        .all(opts.projectId, limit)
        .map((r) => this.fromRaw(r))
    }
    return this.db
      .prepare<[number], SessionRaw>('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?')
      .all(limit)
      .map((r) => this.fromRaw(r))
  }

  updateState(id: string, state: SessionState, now = Date.now()): void {
    this.db.prepare<[string, number, string]>(
      'UPDATE sessions SET state = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(state), now, id)
  }

  setStatus(id: string, status: SessionStatus, now = Date.now()): void {
    this.db.prepare<[SessionStatus, number, string]>(
      'UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?',
    ).run(status, now, id)
  }

  setTitle(id: string, title: string, now = Date.now()): void {
    this.db.prepare<[string, number, string]>(
      'UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?',
    ).run(title, now, id)
  }

  setContainerId(id: string, cid: string | null): void {
    this.db.prepare<[string | null, string]>(
      'UPDATE sessions SET container_id = ? WHERE id = ?',
    ).run(cid, id)
  }

  setSnapshotPath(id: string, p: string | null, hibernatedAt: number | null = null): void {
    this.db.prepare<[string | null, number | null, string]>(
      'UPDATE sessions SET snapshot_path = ?, hibernated_at = ? WHERE id = ?',
    ).run(p, hibernatedAt, id)
  }

  /** Set (sleep) or clear (wake) the hibernation time; leaves snapshot_path alone. */
  setHibernatedAt(id: string, at: number | null): void {
    this.db.prepare<[number | null, string]>(
      'UPDATE sessions SET hibernated_at = ? WHERE id = ?',
    ).run(at, id)
  }

  count(): number {
    return this.db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM sessions').get()?.n ?? 0
  }

  /** Every session id, unbounded (list() stops at its limit). */
  ids(): string[] {
    return this.db.prepare<[], { id: string }>('SELECT id FROM sessions').all().map((r) => r.id)
  }

  /** Legacy snapshot files still referenced by a session row. */
  snapshotPaths(): string[] {
    return this.db
      .prepare<[], { p: string }>('SELECT snapshot_path AS p FROM sessions WHERE snapshot_path IS NOT NULL')
      .all()
      .map((r) => r.p)
  }

  delete(id: string): boolean {
    const r = this.db.prepare<[string]>('DELETE FROM sessions WHERE id = ?').run(id)
    return r.changes > 0
  }

  /** Boot recovery: anything stuck in `running` from a prior process is now `idle`. */
  resetRunningToIdle(now = Date.now()): number {
    const r = this.db
      .prepare<[number]>("UPDATE sessions SET status = 'idle', updated_at = ? WHERE status = 'running'")
      .run(now)
    return r.changes
  }

  private fromRaw(r: SessionRaw): SessionRow {
    return {
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      status: r.status,
      state: JSON.parse(r.state) as SessionState,
      containerId: r.container_id,
      snapshotPath: r.snapshot_path,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      hibernatedAt: r.hibernated_at,
    }
  }
}

export class MessageRepo {
  constructor(private readonly db: Db) {}

  append(input: {
    sessionId: string
    turn: number
    ord: number
    role: Role
    content: ContentBlock[]
    now?: number
  }): MessageRow {
    const id = randomUUID()
    const now = input.now ?? Date.now()
    this.db.prepare<[string, string, number, number, Role, string, number]>(
      `INSERT INTO messages(id, session_id, turn, ord, role, content, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.sessionId, input.turn, input.ord, input.role, JSON.stringify(input.content), now)
    return {
      id,
      sessionId: input.sessionId,
      turn: input.turn,
      ord: input.ord,
      role: input.role,
      content: input.content,
      createdAt: now,
    }
  }

  listForSession(sessionId: string): MessageRow[] {
    return this.db
      .prepare<[string], MessageRaw>(
        'SELECT * FROM messages WHERE session_id = ? ORDER BY turn ASC, ord ASC',
      )
      .all(sessionId)
      .map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        turn: r.turn,
        ord: r.ord,
        role: r.role,
        content: JSON.parse(r.content) as ContentBlock[],
        createdAt: r.created_at,
      }))
  }

  countForSession(sessionId: string): number {
    const row = this.db
      .prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
      .get(sessionId)
    return row?.n ?? 0
  }

  /** Delete a session's whole conversation (clear chat). Returns the rows removed. */
  deleteForSession(sessionId: string): number {
    return this.db.prepare<[string]>('DELETE FROM messages WHERE session_id = ?').run(sessionId).changes
  }

  /** Last (turn, ord) used for this session — for resuming append ordinals. */
  maxPosition(sessionId: string): { turn: number; ord: number } {
    const row = this.db
      .prepare<[string], { turn: number | null; ord: number | null }>(
        'SELECT MAX(turn) AS turn, MAX(ord) AS ord FROM messages WHERE session_id = ?',
      )
      .get(sessionId)
    return { turn: row?.turn ?? 0, ord: row?.ord ?? 0 }
  }
}

export class PermissionRuleRepo {
  constructor(private readonly db: Db) {}

  add(input: {
    scope: 'global' | 'session' | 'project'
    scopeId?: string | null
    tool: string
    pattern?: string | null
    decision: 'allow' | 'deny'
    now?: number
  }): RuleRow {
    const id = randomUUID()
    const now = input.now ?? Date.now()
    this.db.prepare<
      [string, 'global' | 'session' | 'project', string | null, string, string | null, 'allow' | 'deny', number]
    >(
      `INSERT INTO permission_rules(id, scope, scope_id, tool, pattern, decision, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.scope, input.scopeId ?? null, input.tool, input.pattern ?? null, input.decision, now)
    return {
      id,
      scope: input.scope,
      scopeId: input.scopeId ?? null,
      tool: input.tool,
      pattern: input.pattern ?? null,
      decision: input.decision,
      createdAt: now,
    }
  }

  list(opts?: { scope?: 'global' | 'session' | 'project'; scopeId?: string; tool?: string }): RuleRow[] {
    const conds: string[] = []
    const params: unknown[] = []
    if (opts?.scope) {
      conds.push('scope = ?')
      params.push(opts.scope)
    }
    if (opts?.scopeId !== undefined) {
      conds.push('scope_id = ?')
      params.push(opts.scopeId)
    }
    if (opts?.tool) {
      conds.push('tool = ?')
      params.push(opts.tool)
    }
    const where = conds.length > 0 ? 'WHERE ' + conds.join(' AND ') : ''
    return (
      this.db.prepare<unknown[], RuleRaw>(`SELECT * FROM permission_rules ${where} ORDER BY created_at ASC`).all(...params)
    ).map((r) => ({
      id: r.id,
      scope: r.scope,
      scopeId: r.scope_id,
      tool: r.tool,
      pattern: r.pattern,
      decision: r.decision,
      createdAt: r.created_at,
    }))
  }

  delete(id: string): boolean {
    return this.db.prepare<[string]>('DELETE FROM permission_rules WHERE id = ?').run(id).changes > 0
  }
}

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  get<T>(key: string): T | undefined {
    const row = this.db.prepare<[string], { value: string }>('SELECT value FROM settings WHERE key = ?').get(key)
    if (!row) return undefined
    try {
      return JSON.parse(row.value) as T
    } catch {
      // fall back to raw string if value isn't JSON
      return row.value as unknown as T
    }
  }

  set(key: string, value: unknown): void {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value)
    this.db.prepare<[string, string]>(
      'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, serialized)
  }

  delete(key: string): boolean {
    return this.db.prepare<[string]>('DELETE FROM settings WHERE key = ?').run(key).changes > 0
  }
}
