import { useRef, useState } from 'react'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'

export function Composer() {
  const { status, sendMessage, abort, current } = useStore()
  const ref = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState('')
  const streaming = status === 'streaming'

  function resize() {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`
  }

  function submit() {
    const t = text.trim()
    if (!t || streaming) return
    void sendMessage(t)
    setText('')
    requestAnimationFrame(resize)
  }

  if (!current) return null

  return (
    <div className="shrink-0 px-4 pb-4 pt-2">
      <div className="mx-auto max-w-[760px]">
        <div className="rounded-2xl border border-white/[0.09] bg-ink-850 focus-within:border-signal/45 focus-within:shadow-[0_0_0_4px_rgb(200_245_96/0.06)] transition-all">
          <textarea
            ref={ref}
            rows={1}
            value={text}
            onChange={(e) => { setText(e.target.value); resize() }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
            placeholder={streaming ? 'The agent is working… you can type your next message' : 'Ask for a change, a feature, a fix…'}
            aria-label="Message the agent"
            className="block w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[14px] leading-relaxed text-fg placeholder:text-fg-faint outline-none max-h-[220px]"
          />
          <div className="flex items-center justify-between gap-2 pl-4 pr-2 pb-2">
            <span className="text-[11px] text-fg-faint truncate">
              {streaming ? 'Working in the sandbox…' : 'Enter to send · Shift+Enter for a new line'}
            </span>
            {streaming ? (
              <button
                onClick={abort}
                aria-label="Stop the agent"
                className="h-8 flex items-center gap-1.5 px-3 rounded-xl text-[12px] font-medium text-fg bg-white/[0.07] hover:bg-danger/20 hover:text-danger border border-white/[0.08] transition-colors"
              >
                <Icon name="stop" size={13} strokeWidth={2.4} />
                Stop
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={!text.trim()}
                aria-label="Send"
                className="grid place-items-center size-8 rounded-xl bg-signal text-signal-ink hover:bg-signal-strong disabled:bg-ink-700 disabled:text-fg-faint transition-colors"
              >
                <Icon name="send" size={16} strokeWidth={2.2} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
