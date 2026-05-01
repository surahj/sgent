import { useStore } from '../store/index.js'
import { useNavigate } from 'react-router-dom'

const MODE_LABELS: Record<string, string> = {
  default: 'Default',
  acceptEdits: 'Accept Edits',
  plan: 'Plan',
  bypassPermissions: 'Bypass (dev)',
}

export function Topbar() {
  const { current, sessions, newSession, logout } = useStore()
  const navigate = useNavigate()

  async function handleNew() {
    const id = await newSession()
    if (id) navigate(`/sessions/${id}`)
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

      {/* Mode indicator */}
      {current && (
        <span className="text-xs text-neutral-500">
          {MODE_LABELS[current.permissionMode] ?? current.permissionMode}
        </span>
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
