import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'
import type { SessionDto } from '../lib/types.js'
import { SessionMenu } from './SessionMenu.js'

export function relativeTime(ms: number | undefined, now = Date.now()): string {
  if (!ms) return ''
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 7) return `${d}d ago`
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function Wordmark({ size = 'md' }: { size?: 'md' | 'lg' }) {
  return (
    <span className={`inline-flex items-baseline gap-1.5 select-none ${size === 'lg' ? 'text-[34px]' : 'text-[22px]'}`}>
      <span className="font-display italic leading-none text-fg tracking-[-0.01em]">sgent</span>
      <span className={`rounded-full bg-signal ${size === 'lg' ? 'size-2' : 'size-1.5'}`} aria-hidden="true" />
    </span>
  )
}

export function Sidebar({ onCollapse }: { onCollapse: () => void }) {
  const { sessions, current, newSession, logout } = useStore()
  const navigate = useNavigate()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)

  // Refresh relative times once a minute.
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])

  async function handleNew() {
    setCreating(true)
    try {
      const id = await newSession()
      if (id) navigate(`/sessions/${id}`)
    } finally {
      setCreating(false)
    }
  }

  const ordered = [...sessions].sort((a, b) => (b.lastTurnAt ?? 0) - (a.lastTurnAt ?? 0))

  return (
    <aside className="h-full w-full flex flex-col bg-ink-900 border-r border-white/[0.06]" aria-label="Sessions">
      <div className="h-14 flex items-center justify-between px-4 shrink-0">
        <Link to="/" className="rounded-md" aria-label="Sgent home"><Wordmark /></Link>
        <button
          onClick={onCollapse}
          aria-label="Hide sidebar"
          title="Hide sidebar"
          className="grid place-items-center size-8 rounded-md text-fg-subtle hover:text-fg hover:bg-white/[0.06] transition-colors"
        >
          <Icon name="sidebar" size={17} />
        </button>
      </div>

      <div className="px-3 pb-3 shrink-0">
        <button
          onClick={() => void handleNew()}
          disabled={creating}
          className="group w-full h-9 flex items-center gap-2 px-3 rounded-lg bg-signal text-signal-ink text-[13px] font-semibold hover:bg-signal-strong active:translate-y-px transition-all disabled:opacity-60 shadow-[0_0_0_1px_rgb(200_245_96/0.3),0_8px_24px_-12px_rgb(200_245_96/0.55)]"
        >
          <Icon name="plus" size={16} strokeWidth={2.2} />
          New session
        </button>
      </div>

      <div className="px-4 pt-2 pb-1.5 text-[11px] font-medium uppercase tracking-[0.12em] text-fg-faint shrink-0">
        Sessions
      </div>

      <nav className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
        {ordered.length === 0 ? (
          <p className="px-2 py-6 text-[13px] text-fg-subtle leading-relaxed">
            No sessions yet. Start one and describe what to build.
          </p>
        ) : (
          <ul className="space-y-0.5">
            {ordered.map((s, i) => (
              <SessionRow
                key={s.id}
                s={s}
                index={i}
                active={s.id === current?.id}
                editing={editing === s.id}
                onEdit={() => setEditing(s.id)}
                onDoneEditing={() => setEditing(null)}
              />
            ))}
          </ul>
        )}
      </nav>

      <div className="shrink-0 border-t border-white/[0.06] px-2 py-2">
        <button
          onClick={() => void logout()}
          className="w-full h-8 flex items-center gap-2.5 px-2.5 rounded-md text-[13px] text-fg-subtle hover:text-fg hover:bg-white/[0.05] transition-colors"
        >
          <Icon name="logout" size={15} />
          Sign out
        </button>
      </div>
    </aside>
  )
}

function SessionRow({ s, index, active, editing, onEdit, onDoneEditing }: {
  s: SessionDto
  index: number
  active: boolean
  editing: boolean
  onEdit: () => void
  onDoneEditing: () => void
}) {
  const { renameSession, status } = useStore()
  const navigate = useNavigate()
  const working = active && status === 'streaming'
  const asleep = s.status === 'hibernated'
  const untitled = !s.title || s.title === 'Untitled session'

  return (
    <li
      style={{ animationDelay: `${Math.min(index, 12) * 18}ms` }}
      className={`group relative flex items-center gap-2 rounded-lg pl-3 pr-1.5 h-[52px] cursor-pointer animate-rise transition-colors ${
        active ? 'bg-white/[0.06]' : 'hover:bg-white/[0.035]'
      }`}
      onClick={() => !editing && navigate(`/sessions/${s.id}`)}
    >
      {active && <span className="absolute left-0 top-3 bottom-3 w-[2px] rounded-full bg-signal" aria-hidden="true" />}
      <div className="flex-1 min-w-0">
        {editing ? (
          <TitleInput
            initial={untitled ? '' : s.title}
            onDone={async (v) => {
              if (v !== null && v.trim() && v.trim() !== s.title) await renameSession(s.id, v)
              onDoneEditing()
            }}
          />
        ) : (
          <a
            href={`/sessions/${s.id}`}
            onClick={(e) => { e.preventDefault(); navigate(`/sessions/${s.id}`) }}
            aria-current={active ? 'page' : undefined}
            className={`block truncate text-[13px] leading-5 outline-none ${active ? 'text-fg font-medium' : untitled ? 'text-fg-subtle italic' : 'text-fg-muted group-hover:text-fg'}`}
          >
            {untitled ? 'Untitled session' : s.title}
          </a>
        )}
        <div className="flex items-center gap-1.5 text-[11px] text-fg-faint leading-4 mt-0.5">
          {working ? (
            <><span className="size-1.5 rounded-full bg-signal animate-breathe" aria-hidden="true" /><span className="text-signal/80">working…</span></>
          ) : asleep ? (
            <><Icon name="moon" size={11} /><span>asleep · {relativeTime(s.lastTurnAt)}</span></>
          ) : (
            <span>{relativeTime(s.lastTurnAt)}</span>
          )}
        </div>
      </div>
      {!editing && (
        <div
          className={`shrink-0 transition-opacity ${active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'}`}
          onClick={(e) => e.stopPropagation()}
        >
          <SessionMenu session={{ id: s.id, title: untitled ? 'Untitled session' : s.title }} onRename={onEdit} compact />
        </div>
      )}
    </li>
  )
}

/** Inline title editor: Enter saves, Escape cancels, blur saves. */
export function TitleInput({ initial, onDone, className = '' }: { initial: string; onDone: (value: string | null) => void; className?: string }) {
  const [v, setV] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  const finish = (value: string | null) => {
    if (done.current) return
    done.current = true
    onDone(value)
  }
  return (
    <input
      ref={ref}
      value={v}
      maxLength={120}
      placeholder="Session name"
      aria-label="Session name"
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(v)
        if (e.key === 'Escape') finish(null)
      }}
      onBlur={() => finish(v)}
      className={`w-full bg-ink-950 border border-signal/60 rounded-md px-2 h-7 text-[13px] text-fg outline-none placeholder:text-fg-faint ${className}`}
    />
  )
}
