import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Tool } from '../types.js'

export interface ToolApiDefinition {
  name: string
  description: string
  input_schema: object
}

export class ToolRegistry {
  private tools = new Map<string, Tool>()

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`)
    }
    this.tools.set(tool.name, tool)
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name)
  }

  all(): Tool[] {
    return [...this.tools.values()]
  }

  toApiDefinitions(): ToolApiDefinition[] {
    return this.all().map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: zodToJsonSchema(t.inputSchema) as object,
    }))
  }
}
