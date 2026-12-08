import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './Icon.js'

export interface MenuItem {
  label: string
  icon: IconName
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
  hint?: string
}

/**
 * A small anchored menu. The trigger is rendered by the caller (any element);
 * the menu opens below it, aligned to `align`, in a portal so panel overflow
 * never clips it. Arrow keys move, Enter selects, Escape closes.
 */
export function Menu({ trigger, items, align = 'end', label }: {
  trigger: (props: { onClick: (e: React.MouseEvent) => void; 'aria-expanded': boolean; 'aria-haspopup': 'menu'; ref: React.Ref<HTMLButtonElement> }) => ReactNode
  items: MenuItem[]
  align?: 'start' | 'end'
  label: string
}) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [focus, setFocus] = useState(0)
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return
    const r = btnRef.current.getBoundingClientRect()
    const width = 200
    const left = align === 'end' ? Math.max(8, r.right - width) : Math.min(r.left, window.innerWidth - width - 8)
    setPos({ top: r.bottom + 6, left })
  }, [open, align])

  useEffect(() => {
    if (!open) return
    const enabled = items.map((it, i) => (it.disabled ? -1 : i)).filter((i) => i >= 0)
    setFocus(enabled[0] ?? 0)
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !btnRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus() }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', () => setOpen(false), { once: true })
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, items])

  useEffect(() => {
    if (open) menuRef.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]')[focus]?.focus()
  }, [open, focus, pos])

  function onMenuKey(e: React.KeyboardEvent) {
    const enabled = items.map((it, i) => (it.disabled ? -1 : i)).filter((i) => i >= 0)
    const at = enabled.indexOf(focus)
    if (e.key === 'ArrowDown') { e.preventDefault(); setFocus(enabled[(at + 1) % enabled.length]!) }
    if (e.key === 'ArrowUp') { e.preventDefault(); setFocus(enabled[(at - 1 + enabled.length) % enabled.length]!) }
  }

  return (
    <>
      {trigger({
        ref: btnRef,
        'aria-expanded': open,
        'aria-haspopup': 'menu',
        onClick: (e) => { e.stopPropagation(); setOpen((o) => !o) },
      })}
      {open && pos && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          style={{ top: pos.top, left: pos.left }}
          className="fixed z-50 w-[200px] p-1 rounded-xl border border-white/[0.08] bg-ink-850/95 backdrop-blur-md shadow-[0_16px_40px_-12px_rgb(0_0_0/0.8)] animate-rise"
        >
          {items.map((it, i) => (
            <button
              key={it.label}
              role="menuitem"
              disabled={it.disabled}
              tabIndex={i === focus ? 0 : -1}
              onClick={(e) => { e.stopPropagation(); setOpen(false); it.onSelect() }}
              onMouseEnter={() => !it.disabled && setFocus(i)}
              className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] text-left outline-none transition-colors disabled:opacity-35 disabled:cursor-not-allowed ${
                it.danger
                  ? 'text-danger focus:bg-danger/10'
                  : 'text-fg-muted focus:text-fg focus:bg-white/[0.06]'
              }`}
            >
              <Icon name={it.icon} size={15} />
              <span className="flex-1">{it.label}</span>
              {it.hint && <span className="text-[11px] text-fg-faint">{it.hint}</span>}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  )
}
