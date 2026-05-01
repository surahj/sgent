// v1 schema. ALTER migrations land in subsequent files when needed;
// this string is treated as the single source of truth for v1.
export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('idle','running','hibernated','error')),
  state           TEXT NOT NULL,
  container_id    TEXT,
  snapshot_path   TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  hibernated_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn        INTEGER NOT NULL,
  ord         INTEGER NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_turn ON messages(session_id, turn, ord);

CREATE TABLE IF NOT EXISTS permission_rules (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('global','session','project')),
  scope_id    TEXT,
  tool        TEXT NOT NULL,
  pattern     TEXT,
  decision    TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rules_lookup ON permission_rules(scope, tool, scope_id);
`
