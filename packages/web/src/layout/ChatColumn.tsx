import { useState } from 'react'
import { Composer } from '../chat/Composer.js'
import { Messages } from '../chat/Messages.js'
import { PermissionPrompt } from '../chat/PermissionPrompt.js'
import { Icon } from '../components/Icon.js'
import { Menu } from '../components/Menu.js'
import type { SessionDto } from '../lib/types.js'
import { useStore } from '../store/index.js'
import { SessionMenu } from './SessionMenu.js'
import { TitleInput } from './Sidebar.js'

type Mode = SessionDto['permissionMode']
export const MODES: Array<{ id: Mode; label: string; hint: string }> = [
  { id: 'default', label: 'Ask first', hint: 'Asks before edits and commands' },
  { id: 'acceptEdits', label: 'Auto-edit', hint: 'Edits files freely, asks for commands' },
  { id: 'plan', label: 'Plan only', hint: 'Read-only: looks, doesn’t touch' },
  { id: 'bypassPermissions', label: 'Bypass', hint: 'Never asks — for development' },
]

function ModePicker() {
  const { current, setPermissionMode } = useStore()
  if (!current) return null
  const active = MODES.find((m) => m.id === current.permissionMode) ?? MODES[0]!
  return (
    <Menu
      label="Permission mode"
      items={MODES.map((m) => ({
        label: m.label,
        hint: m.id === active.id ? 'on' : '',
        icon: m.id === active.id ? 'check' : 'shield',
        onSelect: () => void setPermissionMode(m.id),
      }))}
      trigger={(p) => (
        <button
          {...p}
          title={`${active.label}: ${active.hint}`}
          aria-label={`Permission mode: ${active.label}. Change`}
          className={`h-7 shrink-0 whitespace-nowrap flex items-center gap-1.5 pl-2 pr-1.5 rounded-full border text-[12px] transition-colors ${
            current.permissionMode === 'bypassPermissions'
              ? 'border-warn/40 text-warn bg-warn/[0.06] hover:bg-warn/10'
              : 'border-white/[0.09] text-fg-muted hover:text-fg hover:border-white/[0.16]'
          }`}
        >
          <Icon name="shield" size={13} />
          <span className="hidden @[440px]:inline">{active.label}</span>
          <Icon name="chevronDown" size={13} className="opacity-60" />
        </button>
      )}
    />
  )
}

function ChatHeader({ sidebarHidden, onShowSidebar }: { sidebarHidden: boolean; onShowSidebar: () => void }) {
  const { current, renameSession } = useStore()
  const [editing, setEditing] = useState(false)
  if (!current) return null
  const untitled = !current.title || current.title === 'Untitled session'

  return (
    <header className="@container h-14 shrink-0 flex items-center gap-2 pl-3 pr-2.5 border-b border-white/[0.06]">
      {sidebarHidden && (
        <button
          onClick={onShowSidebar}
          aria-label="Show sidebar"
          title="Show sidebar"
          className="grid place-items-center size-8 rounded-md text-fg-subtle hover:text-fg hover:bg-white/[0.06] transition-colors"
        >
          <Icon name="sidebar" size={17} />
        </button>
      )}
      <div className="flex-1 min-w-0 pl-1">
        {editing ? (
          <TitleInput
            initial={untitled ? '' : current.title}
            className="h-8 text-[14px] max-w-md"
            onDone={async (v) => {
              if (v !== null && v.trim() && v.trim() !== current.title) await renameSession(current.id, v)
              setEditing(false)
            }}
          />
        ) : (
          <button
            onClick={() => setEditing(true)}
            title="Rename"
            className={`max-w-full truncate text-left text-[14px] font-medium rounded-md px-1.5 -mx-1.5 py-1 hover:bg-white/[0.05] transition-colors ${untitled ? 'text-fg-subtle italic font-normal' : 'text-fg'}`}
          >
            {untitled ? 'Untitled session' : current.title}
          </button>
        )}
      </div>
      <ModePicker />
      <SessionMenu session={{ id: current.id, title: untitled ? 'Untitled session' : current.title }} onRename={() => setEditing(true)} />
    </header>
  )
}

export function ChatColumn({ sidebarHidden, onShowSidebar }: { sidebarHidden: boolean; onShowSidebar: () => void }) {
  return (
    <section className="h-full flex flex-col min-h-0 bg-ink-900" aria-label="Chat">
      <ChatHeader sidebarHidden={sidebarHidden} onShowSidebar={onShowSidebar} />
      <Messages />
      <PermissionPrompt />
      <Composer />
    </section>
  )
}
