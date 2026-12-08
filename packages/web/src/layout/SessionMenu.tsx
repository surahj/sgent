import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ConfirmDialog } from '../components/ConfirmDialog.js'
import { Icon } from '../components/Icon.js'
import { Menu } from '../components/Menu.js'
import { useStore } from '../store/index.js'

/**
 * The ⋯ menu for one session: Rename, Clear chat, Delete. Used on sidebar
 * rows and in the chat header. Clear and Delete ask first and say exactly
 * what is lost and what stays.
 */
export function SessionMenu({ session, onRename, compact }: {
  session: { id: string; title: string }
  onRename: () => void
  compact?: boolean
}) {
  const { clearChat, deleteSession, status, current } = useStore()
  const navigate = useNavigate()
  const [dialog, setDialog] = useState<'clear' | 'delete' | null>(null)
  const [busy, setBusy] = useState(false)
  const running = status === 'streaming' && current?.id === session.id

  async function confirm() {
    setBusy(true)
    try {
      if (dialog === 'clear') {
        await clearChat(session.id)
      } else if (dialog === 'delete') {
        const wasCurrent = useStore.getState().current?.id === session.id
        const nextId = await deleteSession(session.id)
        if (wasCurrent) navigate(nextId ? `/sessions/${nextId}` : '/')
      }
    } finally {
      setBusy(false)
      setDialog(null)
    }
  }

  return (
    <>
      <Menu
        label={`Actions for ${session.title}`}
        items={[
          { label: 'Rename', icon: 'pencil', onSelect: onRename },
          { label: 'Clear chat', icon: 'eraser', onSelect: () => setDialog('clear'), disabled: running, ...(running ? { hint: 'busy' } : {}) },
          { label: 'Delete session', icon: 'trash', onSelect: () => setDialog('delete'), danger: true },
        ]}
        trigger={(p) => (
          <button
            {...p}
            aria-label={`Session actions for ${session.title}`}
            title="Session actions"
            className={`grid place-items-center rounded-md text-fg-subtle hover:text-fg hover:bg-white/[0.07] aria-expanded:text-fg aria-expanded:bg-white/[0.07] transition-colors ${compact ? 'size-6' : 'size-8'}`}
          >
            <Icon name="more" size={compact ? 16 : 18} strokeWidth={2.6} />
          </button>
        )}
      />
      <ConfirmDialog
        open={dialog === 'clear'}
        icon="eraser"
        title="Clear this chat?"
        body={<>The conversation with the agent is erased and it starts with a fresh memory. <span className="text-fg">Files, the sandbox and running previews are kept.</span></>}
        confirmLabel="Clear chat"
        busy={busy}
        onConfirm={() => void confirm()}
        onCancel={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === 'delete'}
        icon="trash"
        danger
        title={`Delete “${session.title}”?`}
        body={<>The chat, every file in its workspace and its sandbox are deleted. <span className="text-fg">This can’t be undone.</span></>}
        confirmLabel="Delete session"
        busy={busy}
        onConfirm={() => void confirm()}
        onCancel={() => setDialog(null)}
      />
    </>
  )
}
