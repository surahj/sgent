import { useState } from 'react'
import { useStore } from '../store/index.js'
import { useNavigate } from 'react-router-dom'

const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const
const MODE_LABELS: Record<string, string> = {
  default:            'Default',
  acceptEdits:        'Accept Edits',
  plan:               'Plan (read-only)',
  bypassPermissions:  'Bypass (dev)',
}

export function Topbar() {
  const { current, sessions, newSession, logout } = useStore()
  const navigate = useNavigate()
  const [savingMode, setSavingMode] = useState(false)

  async function handleNew() {
    const id = await newSession()
    if (id) navigate(`/sessions/${id}`)
  }

  async function handleModeChange(e: React.ChangeEvent<HTMLSelectElement>) {
    if (!current) return
    const mode = e.target.value
    setSavingMode(true)
    try {
      await fetch(`/api/sessions/${current.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissionMode: mode }),
      })
    } finally {
      setSavingMode(false)
    }
  }

  return (
    <header className="h-10 flex items-center gap-3 px-4 bg-neutral-900 border-b border-neutral-800 shrink-0">
      <span className="text-blue-400 font-semibold text-sm tracking-wide">sgent</span>

      {/* Session picker */}
      <select
        className="flex-1 max-w-64 bg-neutral-800 text-neutral-200 text-sm rounded px-2 py-0.5 border border-neutral-700 focus:outline-none focus:border-blue-500"
        value={current?.id ?? ''}
        onChange={(e) => { if (e.target.value) navigate(`/sessions/${e.target.value}`) }}
      >
        {!current && <option value="">— select session —</option>}
        {sessions.map((s) => (
          <option key={s.id} value={s.id}>{s.title || s.id.slice(0, 8)}</option>
        ))}
      </select>

      <button
        onClick={handleNew}
        className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-2 py-1 rounded"
      >
        + New
      </button>

      {/* Mode dropdown */}
      {current && (
        <select
          value={current.permissionMode}
          disabled={savingMode}
          onChange={handleModeChange}
          className="text-xs bg-neutral-800 text-neutral-300 border border-neutral-700 rounded px-2 py-0.5 focus:outline-none focus:border-blue-500 disabled:opacity-50"
        >
          {MODES.map(m => (
            <option key={m} value={m}>{MODE_LABELS[m]}</option>
          ))}
        </select>
      )}

      <div className="flex-1" />

      <button
        onClick={logout}
        className="text-xs text-neutral-500 hover:text-neutral-300"
      >
        Sign out
      </button>
    </header>
  )
}
