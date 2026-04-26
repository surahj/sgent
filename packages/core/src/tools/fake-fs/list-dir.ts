import { z } from 'zod'
import type { Tool } from '../../types.js'

const schema = z.object({
  path: z.string().describe('Directory path to list (use "/" for root)'),
})

export const listDirTool: Tool<z.infer<typeof schema>, string[]> = {
  name: 'list_dir',
  description: 'List files in a directory of the workspace.',
  inputSchema: schema,
  async call({ path }, ctx) {
    if (!ctx.fakeFs) return { ok: false, error: 'No filesystem context available' }
    const isRoot = path === '/' || path === '.' || path === ''
    const prefix = path.endsWith('/') ? path : path + '/'
    const entries = [...ctx.fakeFs.keys()].filter((k) => isRoot || k.startsWith(prefix))
    return { ok: true, value: entries.sort() }
  },
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  checkPermissions: () => 'allow',
}
