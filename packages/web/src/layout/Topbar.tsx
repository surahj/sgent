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
  const { current, sessions, newSession, logout, renameSession, deleteSession } = useStore()
  const navigate = useNavigate()
  const [savingMode, setSavingMode] = useState(false)
  const [editing, setEditing] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)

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

  function startEdit() {
    if (!current) return
    setTitleDraft(current.title)
    setEditing(true)
    setConfirmDelete(false)
  }

  async function commitEdit() {
    if (!current) { setEditing(false); return }
    const trimmed = titleDraft.trim()
    if (trimmed && trimmed !== current.title) {
      await renameSession(current.id, trimmed)
    }
    setEditing(false)
  }

  function cancelEdit() {
    setEditing(false)
  }

  async function handleDelete() {
    if (!current) return
    const nextId = await deleteSession(current.id)
    setConfirmDelete(false)
    navigate(nextId ? `/sessions/${nextId}` : '/')
  }

  const isUntitled = current?.title === 'Untitled session'

  return (
    <header className="h-10 flex items-center gap-2 px-4 bg-neutral-900 border-b border-neutral-800 shrink-0">
      <span className="text-blue-400 font-semibold text-sm tracking-wide shrink-0">sgent</span>

      {editing ? (
        <input
          autoFocus
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void commitEdit()
            if (e.key === 'Escape') cancelEdit()
          }}
          onBlur={() => void commitEdit()}
          className="flex-1 max-w-64 bg-neutral-800 text-neutral-100 text-sm rounded px-2 py-0.5 border border-blue-500 focus:outline-none"
        />
      ) : (
        <select
          className="flex-1 max-w-64 bg-neutral-800 text-neutral-200 text-sm rounded px-2 py-0.5 border border-neutral-700 focus:outline-none focus:border-blue-500"
          value={current?.id ?? ''}
          onChange={(e) => { if (e.target.value) navigate(`/sessions/${e.target.value}`) }}
        >
          {!current && <option value="">— select session —</option>}
          {sessions.map((s) => (
            <option key={s.id} value={s.id} className={s.title === 'Untitled session' ? 'text-neutral-500' : ''}>
              {s.title || s.id.slice(0, 8)}
            </option>
          ))}
        </select>
      )}

      {/* Rename button — only when not already editing */}
      {current && !editing && (
        <button
          onClick={startEdit}
          aria-label="Rename session"
          title="Rename session"
          className={`text-sm px-1 rounded hover:bg-neutral-700 ${isUntitled ? 'text-neutral-500' : 'text-neutral-400'}`}
        >
          ✏️
        </button>
      )}

      {/* Delete button / inline confirm */}
      {current && !editing && !confirmDelete && (
        <button
          onClick={() => setConfirmDelete(true)}
          aria-label="Delete session"
          title="Delete session"
          className="text-sm px-1 rounded text-neutral-500 hover:text-red-400 hover:bg-neutral-700"
        >
          🗑
        </button>
      )}
      {confirmDelete && (
        <span className="flex items-center gap-1 shrink-0">
          <span className="text-xs text-red-400">Delete?</span>
          <button
            onClick={() => void handleDelete()}
            className="text-xs bg-red-700 hover:bg-red-600 text-white px-2 py-0.5 rounded"
          >
            Delete
          </button>
          <button
            onClick={() => setConfirmDelete(false)}
            className="text-xs text-neutral-400 hover:text-neutral-200 px-1"
          >
            Cancel
          </button>
        </span>
      )}

      <button
        onClick={handleNew}
        className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-2 py-1 rounded shrink-0"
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
        className="text-xs text-neutral-500 hover:text-neutral-300 shrink-0"
      >
        Sign out
      </button>
    </header>
  )
}
