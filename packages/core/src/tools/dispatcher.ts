import type { ContentBlock, SandboxContext } from '../types.js'
import type { ResolverContext } from '../permissions/resolver.js'
import { resolvePermission } from '../permissions/resolver.js'
import type { ToolRegistry } from './registry.js'

export interface PendingToolCall {
  id: string
  name: string
  input: unknown
}

export async function dispatchToolCalls(
  calls: PendingToolCall[],
  registry: ToolRegistry,
  ctx: SandboxContext,
  resolverCtx?: ResolverContext,
): Promise<ContentBlock[]> {
  const safe: PendingToolCall[] = []
  const unsafe: PendingToolCall[] = []

  for (const call of calls) {
    const tool = registry.get(call.name)
    if (!tool || !tool.isConcurrencySafe(call.input)) {
      unsafe.push(call)
    } else {
      safe.push(call)
    }
  }

  const safeResults = await Promise.all(safe.map((c) => executeOne(c, registry, ctx, resolverCtx)))

  const unsafeResults: ContentBlock[] = []
  for (const call of unsafe) {
    if (ctx.abortSignal.aborted) {
      unsafeResults.push(makeErrorResult(call.id, 'aborted'))
      continue
    }
    unsafeResults.push(await executeOne(call, registry, ctx, resolverCtx))
  }

  return [...safeResults, ...unsafeResults]
}

async function executeOne(
  call: PendingToolCall,
  registry: ToolRegistry,
  ctx: SandboxContext,
  resolverCtx?: ResolverContext,
): Promise<ContentBlock> {
  const tool = registry.get(call.name)
  if (!tool) {
    return makeErrorResult(call.id, `Unknown tool: ${call.name}`)
  }

  const parsed = tool.inputSchema.safeParse(call.input)
  if (!parsed.success) {
    return makeErrorResult(call.id, `Invalid input: ${parsed.error.message}`)
  }

  // Permission resolution — full chain when resolverCtx provided; fall back to
  // tool.checkPermissions() directly when running in bypassPermissions contexts
  // (CLI, tests) that don't supply a resolver.
  if (resolverCtx) {
    const resolution = await resolvePermission(tool, parsed.data, resolverCtx)
    if (resolution.kind === 'deny') {
      return makeErrorResult(call.id, `Permission denied: ${resolution.reason ?? tool.name}`)
    }
  } else {
    // Legacy path: no resolver context — respect explicit tool denials only.
    if (tool.checkPermissions(parsed.data, ctx) === 'deny') {
      return makeErrorResult(call.id, `Permission denied for tool: ${tool.name}`)
    }
  }

  try {
    const result = await tool.call(parsed.data, ctx)
    return {
      type: 'tool_result',
      tool_use_id: call.id,
      content: result.ok ? JSON.stringify(result.value) : (result.error ?? 'Unknown error'),
      is_error: !result.ok,
    }
  } catch (err) {
    return makeErrorResult(call.id, err instanceof Error ? err.message : String(err))
  }
}

function makeErrorResult(toolUseId: string, message: string): ContentBlock {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: message,
    is_error: true,
  }
}
