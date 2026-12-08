import { useRef, useEffect, useMemo, useState } from 'react'
import { Icon, type IconName } from '../components/Icon.js'
import { useStore } from '../store/index.js'
import { deriveItems } from './chatItems.js'
import { UserBubble, AssistantBubble } from './Bubble.js'
import { ToolUseCard } from './ToolUseCard.js'
import { DeployCard } from './DeployCard.js'

const TURN_END: Record<string, { label: string; icon: IconName; tone: string }> = {
  completed:                { label: 'Done', icon: 'check', tone: 'text-fg-faint' },
  max_turns:                { label: 'Stopped: reached the step limit', icon: 'alert', tone: 'text-warn/80' },
  aborted:                  { label: 'Stopped', icon: 'stop', tone: 'text-fg-subtle' },
  token_budget_exhausted:   { label: 'Stopped: token budget used up', icon: 'alert', tone: 'text-warn/80' },
  unrecoverable_error:      { label: 'Stopped by an error', icon: 'alert', tone: 'text-danger/80' },
  permission_denied:        { label: 'Stopped: permission denied', icon: 'x', tone: 'text-danger/80' },
  compression_circuit_open: { label: 'Context compression failed 3× — start a new session', icon: 'alert', tone: 'text-danger/80' },
}

function Rule({ children, tone = 'text-fg-faint' }: { children: React.ReactNode; tone?: string }) {
  return (
    <div className={`flex items-center gap-3 my-4 select-none text-[11px] ${tone}`}>
      <div className="flex-1 h-px bg-white/[0.06]" />
      <span className="shrink-0 flex items-center gap-1.5">{children}</span>
      <div className="flex-1 h-px bg-white/[0.06]" />
    </div>
  )
}

export function Messages() {
  const { events, current, status } = useStore()
  const items = useMemo(() => deriveItems(events), [events])
  const bottomRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [atBottom, setAtBottom] = useState(true)

  function onScroll() {
    const el = scrollRef.current
    if (!el) return
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60)
  }

  // Follow new output only while the reader is at the bottom.
  useEffect(() => {
    if (atBottom) bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [items, atBottom])

  if (!current) return <div className="flex-1" />

  if (items.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center px-8 animate-fade">
        <span className="grid place-items-center size-11 rounded-2xl bg-signal/10 text-signal border border-signal/20">
          <Icon name="spark" size={20} />
        </span>
        <p className="font-display text-[26px] leading-tight text-fg">Fresh start.</p>
        <p className="max-w-[300px] text-[13px] leading-relaxed text-fg-subtle">
          Tell the agent what to build or change. It works in this session’s sandbox and shows the result in the preview.
        </p>
      </div>
    )
  }

  const lastAssistantStreaming = status === 'streaming' && items.at(-1)?.kind !== 'assistant'

  return (
    <div ref={scrollRef} onScroll={onScroll} className="relative flex-1 overflow-y-auto min-h-0" aria-live="polite">
      <div className="mx-auto max-w-[760px] px-5 pt-5 pb-2">
        {items.map((item) => {
          switch (item.kind) {
            case 'user':
              return <UserBubble key={item.id} text={item.text} />
            case 'assistant':
              return <AssistantBubble key={item.id} text={item.text} streaming={item.streaming} />
            case 'tool_use':
              return <ToolUseCard key={item.id} tool={item.tool} input={item.input} status={item.status} result={item.result} />
            case 'turn_end': {
              const t = TURN_END[item.reason] ?? { label: item.reason, icon: 'check' as IconName, tone: 'text-fg-faint' }
              return <Rule key={item.id} tone={t.tone}><Icon name={t.icon} size={12} />{t.label}</Rule>
            }
            case 'deploy':
              return <DeployCard key={item.id} url={item.url} projectName={item.projectName} />
            case 'context_compressed':
              return (
                <div key={item.id} title="Older messages were summarized to fit the context window. The agent keeps a summary of earlier work.">
                  <Rule>Context compressed · {item.messagesCompressed} messages summarized</Rule>
                </div>
              )
            case 'divider':
              return <Rule key={item.id}>Earlier conversation</Rule>
            case 'system':
              return (
                <div
                  key={item.id}
                  className={`flex items-start gap-2 text-[13px] leading-relaxed px-3 py-2.5 rounded-xl mb-3 border ${
                    item.level === 'error'
                      ? 'bg-danger/[0.07] border-danger/20 text-danger'
                      : item.level === 'warn'
                        ? 'bg-warn/[0.06] border-warn/20 text-warn'
                        : 'bg-white/[0.03] border-white/[0.06] text-fg-muted'
                  }`}
                >
                  <Icon name="alert" size={15} className="mt-0.5" />
                  <span className="min-w-0 break-words">{item.text}</span>
                </div>
              )
          }
        })}

        {lastAssistantStreaming && (
          <div className="flex items-center gap-2 py-2 text-[12px] text-fg-subtle" aria-label="Agent is working">
            <span className="size-1.5 rounded-full bg-signal animate-breathe" />
            <span className="size-1.5 rounded-full bg-signal animate-breathe [animation-delay:200ms]" />
            <span className="size-1.5 rounded-full bg-signal animate-breathe [animation-delay:400ms]" />
          </div>
        )}
        <div ref={bottomRef} className="h-2" />
      </div>

      {!atBottom && (
        <button
          onClick={() => {
            bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
            setAtBottom(true)
          }}
          className="sticky bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 h-8 px-3 rounded-full text-[12px] text-fg bg-ink-700/90 backdrop-blur border border-white/[0.08] shadow-lg hover:bg-ink-600 transition-colors animate-rise"
        >
          <Icon name="chevronDown" size={14} />
          Latest
        </button>
      )}
    </div>
  )
}
