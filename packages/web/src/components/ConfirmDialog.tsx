import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './Icon.js'

/**
 * Modal confirmation for actions that lose something. Focus starts on Cancel
 * (the safe choice); Escape or a click outside cancels; Enter on the confirm
 * button confirms.
 */
export function ConfirmDialog({ open, title, body, confirmLabel, icon, danger, busy, onConfirm, onCancel }: {
  open: boolean
  title: string
  body: ReactNode
  confirmLabel: string
  icon: IconName
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<Element | null>(null)

  useEffect(() => {
    if (!open) return
    returnTo.current = document.activeElement
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      ;(returnTo.current as HTMLElement | null)?.focus?.()
    }
  }, [open, onCancel])

  if (!open) return null
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/60 backdrop-blur-[2px] animate-fade"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel() }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-body"
        className="w-full max-w-[400px] rounded-2xl border border-white/[0.08] bg-ink-850 p-5 shadow-[0_24px_60px_-20px_rgb(0_0_0/0.9)] animate-rise"
      >
        <div className="flex items-start gap-3.5">
          <span className={`mt-0.5 grid place-items-center size-9 rounded-xl ${danger ? 'bg-danger/12 text-danger' : 'bg-white/[0.06] text-fg-muted'}`}>
            <Icon name={icon} size={18} />
          </span>
          <div className="min-w-0">
            <h2 id="confirm-title" className="text-[15px] font-semibold text-fg">{title}</h2>
            <div id="confirm-body" className="mt-1.5 text-[13px] leading-relaxed text-fg-muted">{body}</div>
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            ref={cancelRef}
            onClick={onCancel}
            className="h-9 px-3.5 rounded-lg text-[13px] text-fg-muted hover:text-fg hover:bg-white/[0.06] transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className={`h-9 px-3.5 rounded-lg text-[13px] font-medium transition-colors disabled:opacity-50 ${
              danger ? 'bg-danger-strong text-white hover:bg-danger' : 'bg-signal text-signal-ink hover:bg-signal-strong'
            }`}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
