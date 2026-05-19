import { useRef, useEffect, useMemo, useState } from 'react'
import { useStore } from '../store/index.js'
import { deriveItems } from './chatItems.js'
import { UserBubble, AssistantBubble } from './Bubble.js'
import { ToolUseCard } from './ToolUseCard.js'
import { DeployCard } from './DeployCard.js'

const TURN_REASON_LABELS: Record<string, string> = {
  completed:                  '✓ Done',
  max_turns:                  '⚠ Max turns reached',
  aborted:                    '✕ Aborted',
  token_budget_exhausted:     '⚠ Token budget exhausted',
  unrecoverable_error:        '✕ Unrecoverable error',
  permission_denied:          '✕ Permission denied',
  compression_circuit_open:   '✕ Compression failed (3×) — start a new session',
}

export function Messages() {
  const { events, current } = useStore()
  const items = useMemo(() => deriveItems(events), [events])
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [atBottom, setAtBottom] = useState(true)

  // Track whether user has scrolled up
  function onScroll() {
    const el = scrollRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setAtBottom(distFromBottom < 50)
  }

  // Auto-scroll when items change, only if already at bottom
  useEffect(() => {
    if (atBottom) {
      bottomRef.current?.scrollIntoView({ block: 'end' })
    }
  }, [items, atBottom])

  if (!current) {
    return (
      <div className="flex-1 flex items-center justify-center text-neutral-600 text-sm">
        Select or create a session
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center px-6">
        <p className="text-neutral-500 text-sm">Start a conversation</p>
        <p className="text-neutral-700 text-xs">
          The agent has a Docker sandbox — ask it to create files, run commands, or build a project.
        </p>
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="flex-1 overflow-y-auto px-3 pt-3 min-h-0 relative"
    >
      {items.map(item => {
        switch (item.kind) {
          case 'user':
            return <UserBubble key={item.id} text={item.text} />
          case 'assistant':
            return <AssistantBubble key={item.id} text={item.text} streaming={item.streaming} />
          case 'tool_use':
            return (
              <ToolUseCard
                key={item.id}
                tool={item.tool}
                input={item.input}
                status={item.status}
                result={item.result}
              />
            )
          case 'turn_end':
            return (
              <div key={item.id} className="text-xs text-neutral-600 text-center py-1 mb-2">
                {TURN_REASON_LABELS[item.reason] ?? item.reason}
              </div>
            )
          case 'deploy':
            return <DeployCard key={item.id} url={item.url} projectName={item.projectName} />

          case 'context_compressed':
            return (
              <div
                key={item.id}
                className="flex items-center gap-2 my-3 select-none"
                title={`Older messages were summarized to fit the context window. The agent retains a summary of prior work.`}
              >
                <div className="flex-1 h-px bg-neutral-700" />
                <span className="text-neutral-500 text-xs shrink-0">
                  Context compressed · {item.messagesCompressed} messages summarized
                </span>
                <div className="flex-1 h-px bg-neutral-700" />
              </div>
            )

          case 'divider':
            return (
              <div key={item.id} className="flex items-center gap-2 my-3 select-none">
                <div className="flex-1 h-px bg-neutral-800" />
                <span className="text-neutral-600 text-xs shrink-0">Previous conversation</span>
                <div className="flex-1 h-px bg-neutral-800" />
              </div>
            )
          case 'system':
            return (
              <div
                key={item.id}
                className={`text-xs px-3 py-2 rounded mb-2 ${
                  item.level === 'error' ? 'bg-red-950 text-red-300' : 'bg-neutral-800 text-neutral-400'
                }`}
              >
                {item.text}
              </div>
            )
        }
      })}

      {!atBottom && (
        <button
          onClick={() => {
            bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
            setAtBottom(true)
          }}
          className="sticky bottom-3 left-1/2 -translate-x-1/2 text-xs bg-neutral-700 hover:bg-neutral-600 text-white px-3 py-1 rounded-full shadow"
        >
          ↓ Latest
        </button>
      )}

      <div ref={bottomRef} className="h-1" />
    </div>
  )
}
