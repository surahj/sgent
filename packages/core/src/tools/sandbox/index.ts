import { z } from 'zod'
import type { SandboxContext, Tool, ToolResult } from '../../types.js'
import { ToolRegistry } from '../registry.js'
import { abortProcessTool } from '../abort_process.js'
import { deployTool } from '../deploy.js'
import { searchTextTool } from '../search_text.js'
import { startDevServerTool } from '../start_dev_server.js'
import { webFetchTool } from '../web_fetch.js'
import { editFileTool } from './edit-file.js'
import { hashContent } from './read-file-state.js'
import { runCommandTool } from './run-command.js'

async function rpc<T>(
  ctx: SandboxContext,
  tool: string,
  input: unknown,
): Promise<ToolResult<T>> {
  if (!ctx.rpcClient) return { ok: false, error: 'No RPC client available' }
  return ctx.rpcClient.call<T>(tool, input)
}

const readSchema = z.object({
  path: z.string().describe('File path within /workspace'),
})
export const sandboxReadFileTool: Tool<z.infer<typeof readSchema>, string> = {
  name: 'read_file',
  description: 'Read the contents of a file in the workspace.',
  inputSchema: readSchema,
  call: async (input, ctx) => {
    const result = await rpc<string>(ctx, 'read_file', input)
    if (result.ok && typeof result.value === 'string' && ctx.readFileStateCache) {
      ctx.readFileStateCache.set(input.path, {
        contentHash: hashContent(result.value),
        readAt: Date.now(),
      })
    }
    return result
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}

const writeSchema = z.object({
  path: z.string().describe('Path to write to'),
  content: z.string().describe('File content'),
})
export const sandboxWriteFileTool: Tool<
  z.infer<typeof writeSchema>,
  { path: string; bytes: number }
> = {
  name: 'write_file',
  description: 'Write content to a file in the workspace, creating it if needed.',
  inputSchema: writeSchema,
  call: async (input, ctx) => {
    const result = await rpc<{ path: string; bytes: number }>(ctx, 'write_file', input)
    // Update cache so a subsequent edit_file knows current state
    if (result.ok && ctx.readFileStateCache) {
      ctx.readFileStateCache.set(input.path, {
        contentHash: hashContent(input.content),
        readAt: Date.now(),
      })
    }
    return result
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'passthrough', // the permission mode decides
}

const listSchema = z.object({
  path: z.string().describe('Directory path (use "/" for root)'),
})
export const sandboxListDirTool: Tool<z.infer<typeof listSchema>, string[]> = {
  name: 'list_dir',
  description: 'List files in a directory of the workspace.',
  inputSchema: listSchema,
  call: (input, ctx) => rpc<string[]>(ctx, 'list_dir', input),
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}

export { editFileTool }
export { runCommandTool }
export type { RunCommandResult } from './run-command.js'
export * from './read-file-state.js'
export * from './command-classifier.js'
export { searchTextTool } from '../search_text.js'
export { startDevServerTool } from '../start_dev_server.js'
export { webFetchTool } from '../web_fetch.js'
export { abortProcessTool } from '../abort_process.js'
export { deployTool } from '../deploy.js'

export function createSandboxRegistry(): ToolRegistry {
  const r = new ToolRegistry()
  r.register(sandboxReadFileTool)
  r.register(sandboxWriteFileTool)
  r.register(sandboxListDirTool)
  r.register(editFileTool)
  r.register(runCommandTool)
  r.register(searchTextTool)
  r.register(startDevServerTool)
  r.register(webFetchTool)
  r.register(abortProcessTool)
  r.register(deployTool)
  return r
}
