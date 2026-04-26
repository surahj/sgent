import { z } from 'zod'
import type { Tool } from '../../types.js'

const schema = z.object({
  path: z.string().describe('Absolute or relative path to read'),
})

export const readFileTool: Tool<z.infer<typeof schema>, string> = {
  name: 'read_file',
  description: 'Read the contents of a file in the workspace.',
  inputSchema: schema,
  async call({ path }, ctx) {
    if (!ctx.fakeFs) return { ok: false, error: 'No filesystem context available' }
    const content = ctx.fakeFs.get(path)
    if (content === undefined) return { ok: false, error: `File not found: ${path}` }
    return { ok: true, value: content }
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}
