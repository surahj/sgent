// Verbs whose default behavior is purely read-only / observation.
const READ_ONLY_VERBS: ReadonlySet<string> = new Set([
  'cat', 'head', 'wc', 'echo', 'printf',
  'ls', 'find', 'tree', 'stat', 'file',
  'pwd', 'date', 'whoami', 'uname', 'env', 'printenv', 'hostname', 'id',
  'grep', 'rg', 'egrep', 'fgrep', 'ack',
  'diff', 'cmp', 'cksum', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum',
  'which', 'type', 'command',
  'true', 'false',
])

// `tail` is read-only EXCEPT in follow mode (-f / -F / --follow) — that never
// returns and is never concurrency-safe.
function isTailSafe(rest: string[]): boolean {
  return !rest.some((tok) => tok === '-f' || tok === '-F' || tok === '--follow')
}

const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'log', 'status', 'diff', 'show', 'branch', 'rev-parse', 'remote',
])

// `git branch` lists with these; anything else (-d, -D, -m, a new name) changes branches.
const GIT_BRANCH_LIST_FLAGS: ReadonlySet<string> = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '--show-current', '--no-color',
])

// find primaries that delete, run programs or write files.
const FIND_ACTIONS: ReadonlySet<string> = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls',
])

// Per-SUBCOMMAND danger characters. Checked AFTER splitting on logical
// connectors so `&&` and `||` (compound operators) don't false-positive.
// Includes `&` to catch backgrounding (`cmd &`), `>`/`<` for redirection,
// `` ` `` and `$(` for command substitution, `${` for var subst.
const DANGER = /[><`&]|\$\(|\$\{/

const SEPARATORS = /&&|\|\||;|\|/

function isSubcommandReadOnly(sub: string): boolean {
  const trimmed = sub.trim()
  if (!trimmed) return false

  // Reject any subcommand with shell metachars that we don't want to parse around.
  if (DANGER.test(trimmed)) return false

  // Strip leading env-var assignments: `FOO=bar BAZ=qux cmd ...`
  const stripped = trimmed.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '')
  if (!stripped) return false

  const tokens = stripped.split(/\s+/)
  const rawVerb = tokens[0]
  if (!rawVerb) return false
  // Path-prefixed verb: /usr/bin/cat → cat
  const verb = rawVerb.replace(/^.*\//, '')

  const rest = tokens.slice(1)
  if (verb === 'tail') return isTailSafe(rest)
  // These decide permissions too (read-only commands run without a prompt),
  // so verbs that can run or change things given the right arguments are
  // only read-only without them.
  if (verb === 'find') return !rest.some((t) => FIND_ACTIONS.has(t))
  if (verb === 'env') return rest.every((t) => t.startsWith('-') && t !== '-S' && !t.startsWith('--split-string'))
  if (verb === 'tree') return !rest.some((t) => t === '-o' || t.startsWith('-o'))
  if (verb === 'file') return !rest.includes('-C') && !rest.includes('--compile')
  if (verb === 'rg') return !rest.some((t) => t.startsWith('--pre'))
  if (verb === 'ack') return !rest.some((t) => t.startsWith('--pager'))
  if (verb === 'command') return rest[0] === '-v' || rest[0] === '-V'
  if (verb === 'date') return !rest.some((t) => t === '-s' || t.startsWith('--set'))
  if (verb === 'hostname') return rest.every((t) => /^-[a-zA-Z]+$/.test(t) && t !== '-F' && t !== '-b')

  if (verb === 'git') {
    const sub2 = tokens[1]
    if (sub2 === undefined || !GIT_READ_SUBCOMMANDS.has(sub2)) return false
    const args = tokens.slice(2)
    if (args.some((t) => t.startsWith('--output') || t === '--ext-diff')) return false
    if (sub2 === 'branch') return args.every((t) => GIT_BRANCH_LIST_FLAGS.has(t))
    if (sub2 === 'remote') return args.length === 0 || args.every((t) => t === '-v' || t === '--verbose') || args[0] === 'show' || args[0] === 'get-url'
    return true
  }

  // Version queries on common runtimes are observation-only
  if (
    verb === 'node' ||
    verb === 'npm' ||
    verb === 'pnpm' ||
    verb === 'bun' ||
    verb === 'python' ||
    verb === 'python3'
  ) {
    const sub2 = tokens[1]
    return sub2 === '--version' || sub2 === '-v' || sub2 === '-V'
  }

  return READ_ONLY_VERBS.has(verb)
}

/**
 * Returns true if the compound command is safe to run concurrently with other
 * tools — i.e. every subcommand is read-only AND no dangerous metacharacters
 * are present. Fail-closed: returns false on any uncertainty.
 */
export function isCommandConcurrencySafe(command: string): boolean {
  if (!command || !command.trim()) return false
  const subs = command.split(SEPARATORS)
  if (subs.length === 0) return false
  return subs.every(isSubcommandReadOnly)
}

/**
 * Read-only enough to run without asking, in every permission mode. Stricter
 * than isCommandConcurrencySafe: git is left out, because it runs commands
 * named in the repository's own config (core.fsmonitor, diff.external,
 * core.pager), which the agent can write without asking in Auto-edit.
 */
export function isCommandReadOnly(command: string): boolean {
  if (!isCommandConcurrencySafe(command)) return false
  return !command.split(SEPARATORS).some((sub) => {
    const verb = sub.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(/\s+/)[0] ?? ''
    return verb.replace(/^.*\//, '') === 'git'
  })
}

