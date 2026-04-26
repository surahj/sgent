import { z } from 'zod'
import type { Tool } from '../../types.js'

const schema = z.object({
  path: z.string().describe('Path to write to'),
  content: z.string().describe('File content'),
})

export const writeFileTool: Tool<z.infer<typeof schema>, { path: string; bytes: number }> = {
  name: 'write_file',
  description: 'Write content to a file in the workspace, creating it if needed.',
  inputSchema: schema,
  async call({ path, content }, ctx) {
    if (!ctx.fakeFs) return { ok: false, error: 'No filesystem context available' }
    ctx.fakeFs.set(path, content)
    return { ok: true, value: { path, bytes: content.length } }
  },
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: () => 'allow',
}
