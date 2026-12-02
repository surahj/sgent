import type {
  AgentEvent,
  ContentBlock,
  LLMProvider,
  SandboxContext,
  Session,
  TerminalReason,
  TokenUsage,
} from '../types.js'
import { dispatchToolCalls, type PendingToolCall } from '../tools/dispatcher.js'
import type { ToolRegistry } from '../tools/registry.js'
import type { ResolverContext } from '../permissions/resolver.js'
import { SYSTEM_PROMPT } from './system-prompt.js'
import {
  compress,
  DEFAULT_CONTEXT_WINDOW,
  shouldCompress,
} from './compressor.js'
import {
  isCompressionCircuitOpen,
  isLoopCircuitOpen,
  recordCompressionFailure,
  recordCompressionSuccess,
  recordToolCall,
  recordToolFailure,
  recordToolSuccess,
  resetLoopHashes,
} from './circuit.js'

export interface AgentLoopOptions {
  session: Session
  provider: LLMProvider
  registry: ToolRegistry
  ctx: SandboxContext
  resolverCtx?: ResolverContext
  model?: string
  maxTurns?: number
  contextWindow?: number
}

interface InFlightToolCall {
  id: string
  name: string
  jsonAccum: string
}

export async function* agentLoop(
  options: AgentLoopOptions,
): AsyncGenerator<AgentEvent, TerminalReason> {
  const {
    session,
    provider,
    registry,
    ctx,
    resolverCtx,
    model = provider.defaultModel,
    maxTurns = 50,
    contextWindow = DEFAULT_CONTEXT_WINDOW,
  } = options

  let turn = 0

  while (turn < maxTurns) {
    if (ctx.abortSignal.aborted) {
      return { type: 'aborted', reason: 'aborted before turn start' }
    }

    turn++
    // Loop CB tracks repetition WITHIN a turn, not across the whole session.
    resetLoopHashes(session.circuitBreakers)
    yield { type: 'turn_start', turn }

    // Compression gate: if the message history is approaching the context
    // window, summarise older messages before the next provider call. On
    // failure we increment the compression CB; if the CB trips we terminate.
    if (shouldCompress(session.messages, contextWindow)) {
      try {
        const result = await compress(session.messages, {
          provider,
          model,
          signal: ctx.abortSignal,
          contextWindow,
        })
        if (result.compressedCount > 0) {
          session.messages = result.messages
          recordCompressionSuccess(session.circuitBreakers)
          yield { type: 'context:compressed', messagesCompressed: result.compressedCount }
        }
      } catch (err) {
        recordCompressionFailure(session.circuitBreakers)
        if (isCompressionCircuitOpen(session.circuitBreakers)) {
          const reason: TerminalReason = { type: 'compression_circuit_open' }
          yield { type: 'terminal', reason }
          return reason
        }
        // Below the CB threshold: surface as an event but try the turn anyway.
        // The provider will likely 413 / overflow; we let that path drive
        // recovery so we don't double-attribute errors.
        yield {
          type: 'text_delta',
          delta: `\n[compression failed: ${err instanceof Error ? err.message : String(err)}]\n`,
        }
      }
    }

    let textAccum = ''
    const toolCalls: InFlightToolCall[] = []
    const toolCallMap = new Map<string, InFlightToolCall>()
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 }

    try {
      for await (const event of provider.stream({
        messages: session.messages,
        systemPrompt: SYSTEM_PROMPT,
        tools: registry.all(),
        signal: ctx.abortSignal,
        model,
      })) {
        if (ctx.abortSignal.aborted) break

        switch (event.type) {
          case 'text_delta':
            textAccum += event.delta
            yield { type: 'text_delta', delta: event.delta }
            break

          case 'tool_use_start': {
            const call: InFlightToolCall = {
              id: event.id,
              name: event.name,
              jsonAccum: '',
            }
            toolCalls.push(call)
            toolCallMap.set(event.id, call)
            yield { type: 'tool_call_start', id: event.id, name: event.name }
            break
          }

          case 'tool_use_delta': {
            const call = toolCallMap.get(event.id)
            if (call) call.jsonAccum += event.jsonDelta
            break
          }

          case 'tool_use_stop':
            // No-op — we accumulate via deltas; full input is parsed below.
            break

          case 'message_stop':
            usage = event.usage
            session.totalInputTokens += event.usage.inputTokens
            session.totalOutputTokens += event.usage.outputTokens
            session.totalCacheReadTokens += event.usage.cacheReadInputTokens ?? 0
            break

          case 'error':
            throw event.error
        }
      }
    } catch (err) {
      // Orphaned tool_use safety: ensure every tool_use we emitted has a paired
      // tool_result so the message history stays API-valid.
      finalizeAssistantMessage(session, textAccum, toolCalls)
      if (toolCalls.length > 0) {
        const orphanResults: ContentBlock[] = toolCalls.map((c) => ({
          type: 'tool_result',
          tool_use_id: c.id,
          content: '[Request interrupted during tool use]',
          is_error: true,
        }))
        session.messages.push({ role: 'user', content: orphanResults })
      }
      const reason: TerminalReason = ctx.abortSignal.aborted
        ? { type: 'aborted', reason: 'aborted during model stream' }
        : { type: 'unrecoverable_error', error: err instanceof Error ? err : new Error(String(err)) }
      if (reason.type === 'unrecoverable_error') {
        console.error('[agent] unrecoverable error:', reason.error)
      }
      yield { type: 'terminal', reason }
      return reason
    }

    yield { type: 'turn_end', turn, usage }

    finalizeAssistantMessage(session, textAccum, toolCalls)

    if (toolCalls.length === 0) {
      const reason: TerminalReason = { type: 'completed' }
      yield { type: 'terminal', reason }
      return reason
    }

    if (ctx.abortSignal.aborted) {
      const synthetic: ContentBlock[] = toolCalls.map((c) => ({
        type: 'tool_result',
        tool_use_id: c.id,
        content: '[Request interrupted by user]',
        is_error: true,
      }))
      session.messages.push({ role: 'user', content: synthetic })
      const reason: TerminalReason = { type: 'aborted', reason: 'aborted before tool dispatch' }
      yield { type: 'terminal', reason }
      return reason
    }

    const pendingCalls: PendingToolCall[] = toolCalls.map((c) => ({
      id: c.id,
      name: c.name,
      input: parseToolInput(c.jsonAccum),
    }))
    for (const c of pendingCalls) {
      yield { type: 'tool_call_input', id: c.id, name: c.name, input: c.input }
    }

    // Loop CB: if the agent keeps calling the same (name, input) over and over,
    // abort the turn before we dispatch yet another copy. We record every call
    // first so the count is observable even when we short-circuit.
    let loopOffender: { name: string; input: unknown } | null = null
    for (const c of pendingCalls) {
      recordToolCall(session.circuitBreakers, c.name, c.input)
      if (!loopOffender && isLoopCircuitOpen(session.circuitBreakers, c.name, c.input)) {
        loopOffender = { name: c.name, input: c.input }
      }
    }
    if (loopOffender) {
      // Inject a synthetic tool_result so message history stays API-valid,
      // then terminate the loop.
      const synthetic: ContentBlock[] = toolCalls.map((c) => ({
        type: 'tool_result',
        tool_use_id: c.id,
        content: `[loop circuit open: tool "${loopOffender!.name}" repeated with identical input this turn]`,
        is_error: true,
      }))
      session.messages.push({ role: 'user', content: synthetic })
      const reason: TerminalReason = {
        type: 'aborted',
        reason: `loop circuit open: ${loopOffender.name} repeated`,
      }
      yield { type: 'terminal', reason }
      return reason
    }

    const resultBlocks = await dispatchToolCalls(pendingCalls, registry, ctx, resolverCtx)

    for (const block of resultBlocks) {
      if (block.type !== 'tool_result') continue
      const call = toolCallMap.get(block.tool_use_id)
      if (!call) continue
      // Retry CB: track consecutive failures per tool name. We don't terminate
      // when it trips — instead the agent sees the same error repeatedly and
      // (per the system prompt) is expected to change approach. We expose the
      // counter via session state so the UI can warn the user if it likes.
      if (block.is_error) recordToolFailure(session.circuitBreakers, call.name)
      else recordToolSuccess(session.circuitBreakers, call.name)
      yield {
        type: 'tool_call_result',
        id: call.id,
        name: call.name,
        result: block.is_error
          ? { ok: false, error: block.content }
          : { ok: true, value: block.content },
      }
    }

    session.messages.push({ role: 'user', content: resultBlocks })
  }

  const reason: TerminalReason = { type: 'max_turns', turns: turn }
  yield { type: 'terminal', reason }
  return reason
}

function finalizeAssistantMessage(
  session: Session,
  text: string,
  toolCalls: InFlightToolCall[],
): void {
  const blocks: ContentBlock[] = []
  if (text) blocks.push({ type: 'text', text })
  for (const c of toolCalls) {
    blocks.push({
      type: 'tool_use',
      id: c.id,
      name: c.name,
      input: parseToolInput(c.jsonAccum),
    })
  }
  if (blocks.length > 0) session.messages.push({ role: 'assistant', content: blocks })
}

function parseToolInput(json: string): unknown {
  if (!json) return {}
  try {
    return JSON.parse(json)
  } catch {
    return {}
  }
}
