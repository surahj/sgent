import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'
import { Wordmark } from './Sidebar.js'

const STARTERS = [
  'A landing page for a specialty coffee shop, with a menu and opening hours',
  'A Next.js todo app with local storage and keyboard shortcuts',
  'A Python FastAPI service with a /health endpoint and tests',
  'A Vite + React dashboard that charts a CSV I’ll paste',
]

/** No session open: say what Sgent does and start one from a single prompt. */
export function Home({ sidebarHidden, onShowSidebar }: { sidebarHidden: boolean; onShowSidebar: () => void }) {
  const { newSession, sendMessage } = useStore()
  const navigate = useNavigate()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)

  async function start(prompt: string) {
    const p = prompt.trim()
    if (!p || busy) return
    setBusy(true)
    try {
      const id = await newSession()
      if (!id) return
      navigate(`/sessions/${id}`)
      await sendMessage(p)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative h-full overflow-y-auto">
      {sidebarHidden && (
        <button
          onClick={onShowSidebar}
          aria-label="Show sidebar"
          className="absolute top-3 left-3 grid place-items-center size-8 rounded-md text-fg-subtle hover:text-fg hover:bg-white/[0.06] transition-colors"
        >
          <Icon name="sidebar" size={17} />
        </button>
      )}
      <div className="min-h-full flex flex-col items-center justify-center px-6 py-16">
        <div className="w-full max-w-[680px]">
          <div className="animate-rise"><Wordmark size="lg" /></div>
          <h1
            className="mt-6 font-display text-[44px] sm:text-[56px] leading-[1.02] tracking-[-0.02em] text-fg animate-rise"
            style={{ animationDelay: '60ms' }}
          >
            What should we <em className="text-signal">build</em> today?
          </h1>
          <p className="mt-4 max-w-[520px] text-[15px] leading-relaxed text-fg-muted animate-rise" style={{ animationDelay: '120ms' }}>
            Describe it in plain words. Sgent writes the code in its own sandbox, runs it, and shows you a live preview you can keep iterating on.
          </p>

          <form
            onSubmit={(e) => { e.preventDefault(); void start(text) }}
            className="mt-8 group rounded-2xl border border-white/[0.09] bg-ink-850/80 focus-within:border-signal/50 focus-within:shadow-[0_0_0_4px_rgb(200_245_96/0.07)] transition-all animate-rise"
            style={{ animationDelay: '180ms' }}
          >
            <textarea
              ref={ref}
              rows={3}
              value={text}
              autoFocus
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void start(text) }
              }}
              placeholder="Describe an app, a page, an API…"
              aria-label="Describe what to build"
              className="block w-full resize-none bg-transparent px-5 pt-4 pb-2 text-[15px] leading-relaxed text-fg placeholder:text-fg-faint outline-none disabled:opacity-60"
            />
            <div className="flex items-center justify-between px-3 pb-3 pl-5">
              <span className="text-[12px] text-fg-faint">Enter to start · Shift+Enter for a new line</span>
              <button
                type="submit"
                disabled={!text.trim() || busy}
                aria-label="Start session"
                className="h-9 flex items-center gap-1.5 pl-3 pr-3.5 rounded-xl bg-signal text-signal-ink text-[13px] font-semibold hover:bg-signal-strong disabled:bg-ink-700 disabled:text-fg-faint transition-colors"
              >
                {busy ? 'Starting…' : 'Start building'}
                <Icon name="send" size={15} strokeWidth={2.2} />
              </button>
            </div>
          </form>

          <div className="mt-6 animate-rise" style={{ animationDelay: '240ms' }}>
            <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-fg-faint mb-2.5">Or try</p>
            <div className="flex flex-wrap gap-2">
              {STARTERS.map((s) => (
                <button
                  key={s}
                  onClick={() => { setText(s); ref.current?.focus() }}
                  className="text-left text-[13px] leading-snug text-fg-muted px-3 py-2 rounded-xl border border-white/[0.07] bg-white/[0.015] hover:text-fg hover:border-white/[0.14] hover:bg-white/[0.035] transition-colors max-w-[330px]"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
