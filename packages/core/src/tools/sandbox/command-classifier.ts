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

  if (verb === 'tail') return isTailSafe(tokens.slice(1))

  if (verb === 'git') {
    const sub2 = tokens[1]
    return sub2 !== undefined && GIT_READ_SUBCOMMANDS.has(sub2)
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
