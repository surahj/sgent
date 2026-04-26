import type { ContentBlock, SandboxContext } from '../types.js'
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
): Promise<ContentBlock[]> {
  const safe: PendingToolCall[] = []
  const unsafe: PendingToolCall[] = []

  for (const call of calls) {
    const tool = registry.get(call.name)
    // Unknown tools are routed to the serial path so executeOne can return
    // a structured error without racing other concurrent calls.
    if (!tool || !tool.isConcurrencySafe(call.input)) {
      unsafe.push(call)
    } else {
      safe.push(call)
    }
  }

  const safeResults = await Promise.all(safe.map((c) => executeOne(c, registry, ctx)))

  const unsafeResults: ContentBlock[] = []
  for (const call of unsafe) {
    if (ctx.abortSignal.aborted) {
      unsafeResults.push(makeErrorResult(call.id, 'aborted'))
      continue
    }
    unsafeResults.push(await executeOne(call, registry, ctx))
  }

  return [...safeResults, ...unsafeResults]
}

async function executeOne(
  call: PendingToolCall,
  registry: ToolRegistry,
  ctx: SandboxContext,
): Promise<ContentBlock> {
  const tool = registry.get(call.name)
  if (!tool) {
    return makeErrorResult(call.id, `Unknown tool: ${call.name}`)
  }

  const parsed = tool.inputSchema.safeParse(call.input)
  if (!parsed.success) {
    return makeErrorResult(call.id, `Invalid input: ${parsed.error.message}`)
  }

  // v0.1: only 'bypass' permission mode wired — checkPermissions returning
  // 'deny' still rejects; everything else passes through.
  const permission = tool.checkPermissions(parsed.data, ctx)
  if (permission === 'deny') {
    return makeErrorResult(call.id, `Permission denied for tool: ${call.name}`)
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
