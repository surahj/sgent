import { ToolRegistry } from '../registry.js'
import { listDirTool } from './list-dir.js'
import { readFileTool } from './read-file.js'
import { writeFileTool } from './write-file.js'

export { listDirTool } from './list-dir.js'
export { readFileTool } from './read-file.js'
export { writeFileTool } from './write-file.js'

export function createFakeFsRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register(readFileTool)
  registry.register(writeFileTool)
  registry.register(listDirTool)
  return registry
}
