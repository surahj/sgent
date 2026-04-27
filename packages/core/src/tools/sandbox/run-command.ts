import { z } from 'zod'
import type { Tool } from '../../types.js'
import { isCommandConcurrencySafe } from './command-classifier.js'

export interface RunCommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
  truncated: boolean
}

const schema = z.object({
  command: z.string().describe('Shell command to run in /workspace'),
  timeout: z.number().int().positive().optional().describe('Timeout in ms (default 30000)'),
})

const DESCRIPTION = `Execute a shell command in the sandbox /workspace.

Returns { exitCode, stdout, stderr, truncated }. Default timeout is 30000ms.
Output (stdout + stderr combined) is capped at 1MB; the \`truncated\` flag
indicates overflow.

Examples:
- "echo hello"
- "node script.js"
- "ls -la"
- "git status"`

export const runCommandTool: Tool<z.infer<typeof schema>, RunCommandResult> = {
  name: 'run_command',
  description: DESCRIPTION,
  inputSchema: schema,
  call: (input, ctx) => {
    if (!ctx.rpcClient) {
      return Promise.resolve({ ok: false as const, error: 'No RPC client available' })
    }
    return ctx.rpcClient.call<RunCommandResult>('run_command', input)
  },
  isConcurrencySafe: (input) => isCommandConcurrencySafe(input.command),
  isReadOnly: (input) => isCommandConcurrencySafe(input.command),
  checkPermissions: () => 'allow',
}
