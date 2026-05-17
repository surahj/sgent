import { z } from 'zod'
import type { Tool } from '../types.js'

const ALLOWED_FLAGS = new Set([
  '--type', '-t',
  '--glob', '-g',
  '--max-count', '-m',
  '--case-sensitive', '-s',
  '--ignore-case', '-i',
  '--fixed-strings', '-F',
  '--word-regexp', '-w',
  
])

const schema = z.object({
  pattern: z.string().min(1).describe('Search pattern (regex by default)'),
  path: z.string().optional().describe('Directory or file to search (default: /workspace)'),
  flags: z.array(z.string()).optional().describe('Allowed ripgrep flags only'),
  maxBytes: z.number().int().positive().optional().describe('Max result size in bytes (default 500000)'),
})

const DESCRIPTION = `Search for text patterns in workspace files using ripgrep.

Returns matching lines with file path, line number, and content.
Respects .gitignore. Result is size-budgeted (default 500 KB).

Allowed flags: --type/-t, --glob/-g, --max-count/-m,
               --case-sensitive/-s, --ignore-case/-i,
               --fixed-strings/-F, --word-regexp/-w`

export const searchTextTool: Tool<z.infer<typeof schema>, string> = {
  name: 'search_text',
  description: DESCRIPTION,
  inputSchema: schema,
  call: (input, ctx) => {
    if (!ctx.rpcClient) {
      return Promise.resolve({ ok: false as const, error: 'No RPC client available' })
    }
    const flags = input.flags ?? []
    for (const flag of flags) {
      // Skip argument values (e.g. 'ts' in ['--type', 'ts']) — only validate flags starting with '-'
      if (flag.startsWith('-') && !ALLOWED_FLAGS.has(flag)) {
        return Promise.resolve({ ok: false as const, error: `Disallowed ripgrep flag: ${flag}` })
      }
    }
    return ctx.rpcClient.call<string>('search_text', {
      pattern: input.pattern,
      path: input.path,
      // --no-follow prevents symlink escape; --null protects against filenames with newlines
      flags: [...flags, '--no-follow', '--null'],
      maxBytes: input.maxBytes ?? 500_000,
    })
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}
