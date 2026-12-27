import { z } from 'zod'
import type { Tool } from '../../types.js'
import { hashContent } from './read-file-state.js'

const schema = z.object({
  path: z.string().describe('File to edit'),
  old_string: z
    .string()
    .describe('Exact string to find and replace (must match including whitespace)'),
  new_string: z.string().describe('Replacement string'),
})

const DESCRIPTION = `Edit a file by replacing an exact string with a new string.

You must call read_file on this file in this session before calling edit_file —
the tool tracks the file's content hash and will reject the edit if the file
has been modified externally since your last read.

The old_string must match exactly (including whitespace and indentation) and
must occur exactly once in the file. Provide more surrounding context if your
target string is ambiguous.`

export const editFileTool: Tool<
  z.infer<typeof schema>,
  { path: string; bytes: number }
> = {
  name: 'edit_file',
  description: DESCRIPTION,
  inputSchema: schema,
  call: async ({ path, old_string, new_string }, ctx) => {
    if (!ctx.rpcClient) return { ok: false, error: 'No RPC client available' }
    if (old_string === '') {
      return { ok: false, error: 'old_string must be non-empty' }
    }

    // Strict policy: agent must have read this file first
    const cached = ctx.readFileStateCache?.get(path)
    if (!cached) {
      return {
        ok: false,
        error: `File '${path}' has not been read in this session. Call read_file first so we can detect concurrent modifications.`,
      }
    }

    // Re-fetch and compare against the cached hash
    const readResult = await ctx.rpcClient.call<string>('read_file', { path })
    if (!readResult.ok) {
      return { ok: false, error: readResult.error ?? `read_file failed for ${path}` }
    }
    const currentContent = readResult.value as string
    const currentHash = hashContent(currentContent)

    if (cached.contentHash !== currentHash) {
      return {
        ok: false,
        error: `File '${path}' has been modified since you last read it. Re-read it before editing.`,
      }
    }

    // Find exact match — exactly one occurrence required
    const occurrences = currentContent.split(old_string).length - 1
    if (occurrences === 0) {
      return {
        ok: false,
        error: `old_string not found in ${path}. Make sure it matches exactly, including whitespace.`,
      }
    }
    if (occurrences > 1) {
      return {
        ok: false,
        error: `old_string occurs ${occurrences} times in ${path}. Provide more surrounding context to make it unique.`,
      }
    }

    const newContent = currentContent.replace(old_string, new_string)
    const writeResult = await ctx.rpcClient.call<{ path: string; bytes: number }>(
      'write_file',
      { path, content: newContent },
    )

    if (writeResult.ok && ctx.readFileStateCache) {
      ctx.readFileStateCache.set(path, {
        contentHash: hashContent(newContent),
        readAt: Date.now(),
      })
    }
    return writeResult
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'passthrough', // the permission mode decides
}
