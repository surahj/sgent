import type { AgentEvent, SessionDetailDto, UserMessageEvent } from './types.js'

type RawMessage = SessionDetailDto['messages'][number]

export type HistoryFeedEvent = AgentEvent | UserMessageEvent | { type: 'history:divider' }

/**
 * Convert stored Message[] from the API into frontend-renderable events.
 * Returns an empty array for sessions with no history.
 * Prepends a { type: 'history:divider' } sentinel when history is non-empty.
 */
export function historyEventsFromMessages(messages: RawMessage[]): HistoryFeedEvent[] {
  if (messages.length === 0) return []

  const events: HistoryFeedEvent[] = [{ type: 'history:divider' }]
  const toolNames = new Map<string, string>() // tool_use_id → tool name
  let turnCount = 0
  let lastWasAssistant = false

  for (const msg of messages) {
    const isToolResult =
      msg.role === 'user' &&
      msg.content.length > 0 &&
      msg.content.every((c) => c.type === 'tool_result')

    if (msg.role === 'user' && !isToolResult) {
      if (lastWasAssistant) {
        events.push({
          type: 'turn_end',
          turn: turnCount,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          historical: true,
        } as AgentEvent & { historical: true })
        lastWasAssistant = false
      }
      const textBlock = msg.content.find((c) => c.type === 'text')
      if (textBlock) {
        events.push({ type: 'user:message', text: String(textBlock['text'] ?? '') })
      }
    } else if (msg.role === 'assistant') {
      lastWasAssistant = true
      turnCount++
      for (const block of msg.content) {
        if (block.type === 'text') {
          const text = String(block['text'] ?? '')
          if (text.length > 0) {
            events.push({ type: 'text_delta', delta: text })
          }
        } else if (block.type === 'tool_use') {
          const id = String(block['id'] ?? '')
          const name = String(block['name'] ?? 'unknown')
          toolNames.set(id, name)
          events.push({ type: 'tool_call_start', id, name })
          if ('input' in block) events.push({ type: 'tool_call_input', id, name, input: block['input'] })
        }
      }
    } else if (isToolResult) {
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          const toolId = String(block['tool_use_id'] ?? '')
          const name = toolNames.get(toolId) ?? 'unknown'
          const isError = Boolean(block['is_error'])
          const content = String(block['content'] ?? '')
          events.push({
            type: 'tool_call_result',
            id: toolId,
            name,
            result: {
              ok: !isError,
              ...(isError ? { error: content } : { value: content }),
            },
          })
        }
      }
    }
  }

  if (lastWasAssistant) {
    events.push({
      type: 'turn_end',
      turn: turnCount,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      historical: true,
    } as AgentEvent & { historical: true })
  }

  return events
}
