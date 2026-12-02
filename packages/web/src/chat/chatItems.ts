import type { AgentEvent, UserMessageEvent } from '../lib/types.js'

export type ChatItemStatus = 'pending' | 'allowed' | 'denied' | 'running' | 'done' | 'error'

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; streaming: boolean }
  | { kind: 'tool_use'; id: string; toolId: string; tool: string; input: unknown; status: ChatItemStatus; result?: unknown }
  | { kind: 'turn_end'; id: string; reason: string }
  | { kind: 'system'; id: string; level: 'info' | 'warn' | 'error'; text: string }
  | { kind: 'divider'; id: string }
  | { kind: 'deploy'; id: string; url: string; projectName: string }
  | { kind: 'context_compressed'; id: string; messagesCompressed: number }

type AnyEvent = AgentEvent | UserMessageEvent

export function deriveItems(events: AnyEvent[]): ChatItem[] {
  const items: ChatItem[] = []
  // map tool call id → tool_use item for result attachment
  const toolMap = new Map<string, Extract<ChatItem, { kind: 'tool_use' }>>()
  let assistant: Extract<ChatItem, { kind: 'assistant' }> | null = null
  let seq = 0
  const nextId = () => String(++seq)

  for (const ev of events) {
    switch (ev.type) {
      case 'user:message': {
        assistant = null
        items.push({ kind: 'user', id: nextId(), text: (ev as UserMessageEvent).text })
        break
      }

      case 'text_delta': {
        const e = ev as Extract<AgentEvent, { type: 'text_delta' }>
        if (!assistant) {
          assistant = { kind: 'assistant', id: nextId(), text: '', streaming: true }
          items.push(assistant)
        }
        assistant.text += e.delta
        break
      }

      case 'tool_call_start': {
        const e = ev as Extract<AgentEvent, { type: 'tool_call_start' }>
        const item: Extract<ChatItem, { kind: 'tool_use' }> = {
          kind: 'tool_use', id: nextId(), toolId: e.id, tool: e.name, input: {}, status: 'running',
        }
        toolMap.set(e.id, item)
        items.push(item)
        break
      }

      case 'tool_call_input': {
        const e = ev as Extract<AgentEvent, { type: 'tool_call_input' }>
        const item = toolMap.get(e.id)
        if (item) item.input = e.input
        break
      }

      case 'tool_call_result': {
        const e = ev as Extract<AgentEvent, { type: 'tool_call_result' }>
        const item = toolMap.get(e.id)
        if (item) {
          item.result = e.result.ok ? e.result.value : e.result.error
          item.status = e.result.ok ? 'done' : 'error'
        }
        break
      }

      case 'permission:requested': {
        const e = ev as Extract<AgentEvent, { type: 'permission:requested' }>
        // find most-recent running tool matching by tool name
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i]
          if (it !== undefined && it.kind === 'tool_use' && it.tool === e.tool && it.status === 'running') {
            it.status = 'pending'
            // attach the actual input from the permission event (tool_call_start may not have it)
            it.input = e.input
            break
          }
        }
        break
      }

      case 'permission:resolved': {
        const e = ev as Extract<AgentEvent, { type: 'permission:resolved' }>
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i]
          if (it !== undefined && it.kind === 'tool_use' && it.status === 'pending') {
            it.status = e.decision === 'deny' ? 'denied' : 'allowed'
            break
          }
        }
        break
      }

      case 'deploy:done': {
        const e = ev as Extract<AgentEvent, { type: 'deploy:done' }>
        items.push({ kind: 'deploy', id: nextId(), url: e.url, projectName: e.projectName })
        break
      }

      case 'context:compressed': {
        const e = ev as Extract<AgentEvent, { type: 'context:compressed' }>
        items.push({ kind: 'context_compressed', id: nextId(), messagesCompressed: e.messagesCompressed })
        break
      }

      case 'history:divider': {
        items.push({ kind: 'divider', id: nextId() })
        break
      }

      case 'turn_end': {
        if (assistant) { assistant.streaming = false; assistant = null }
        break
      }

      case 'terminal': {
        const e = ev as Extract<AgentEvent, { type: 'terminal' }>
        if (assistant) { assistant.streaming = false; assistant = null }
        // reason is a TerminalReason discriminated union object — extract the string type
        const reasonStr = typeof e.reason === 'object' && e.reason !== null
          ? e.reason.type
          : String(e.reason)
        items.push({ kind: 'turn_end', id: nextId(), reason: reasonStr })
        break
      }
    }
  }

  return items
}
