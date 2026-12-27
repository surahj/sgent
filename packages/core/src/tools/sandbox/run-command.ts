import { z } from 'zod'
import type { Tool } from '../../types.js'
import { isCommandConcurrencySafe, isCommandReadOnly } from './command-classifier.js'

export interface RunCommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
  truncated: boolean
}

// Filled in core-side so the sandbox image's own default never applies.
// 120s covers most cold installs and builds; slow operations (npm install
// of large packages, long test suites) should pass an explicit timeout.
const DEFAULT_TIMEOUT_MS = 120_000

const schema = z.object({
  command: z.string().describe('Shell command to run in /workspace'),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Timeout in ms (default 120000). Use 300000+ for package installs and builds.'),
})

const DESCRIPTION = `Execute a shell command in the sandbox /workspace.

Returns { exitCode, stdout, stderr, truncated }. Default timeout is 120000ms
(2 minutes). Pass a larger timeout (300000+) for package installs and cold
builds — a timed-out command is force-killed and can leave partially-written
files (e.g. truncated native binaries that later crash with "Bus error").
Output (stdout + stderr combined) is capped at 1MB; the \`truncated\` flag
indicates overflow.

Examples:
- "echo hello"
- "node script.js"
- "npm install" with timeout: 300000
- "git status"`

export const runCommandTool: Tool<z.infer<typeof schema>, RunCommandResult> = {
  name: 'run_command',
  description: DESCRIPTION,
  inputSchema: schema,
  call: (input, ctx) => {
    if (!ctx.rpcClient) {
      return Promise.resolve({ ok: false as const, error: 'No RPC client available' })
    }
    return ctx.rpcClient.call<RunCommandResult>('run_command', {
      ...input,
      timeout: input.timeout ?? DEFAULT_TIMEOUT_MS,
    })
  },
  isConcurrencySafe: (input) => isCommandConcurrencySafe(input.command),
  // Plan mode allows read-only commands, git's included (Plan can't write
  // the repo config that would make git run something).
  isReadOnly: (input) => isCommandConcurrencySafe(input.command),
  // Read-only lookups (ls, cat, grep…) run without asking; anything else
  // goes to the permission mode (Ask first / Auto-edit ask, Bypass doesn't).
  checkPermissions: (input) => (isCommandReadOnly(input.command) ? 'allow' : 'passthrough'),
}
