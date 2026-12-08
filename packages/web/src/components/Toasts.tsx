import { Icon } from './Icon.js'
import { useStore } from '../store/index.js'

export function Toasts() {
  const { toasts, removeToast } = useStore()
  if (toasts.length === 0) return null
  return (
    <div className="fixed bottom-5 right-5 z-50 flex flex-col gap-2" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`flex items-start gap-2.5 max-w-sm pl-3 pr-1.5 py-2.5 rounded-xl border backdrop-blur-md shadow-[0_16px_40px_-16px_rgb(0_0_0/0.9)] text-[13px] animate-rise ${
            t.kind === 'error'
              ? 'bg-ink-850/95 border-danger/30 text-fg'
              : 'bg-ink-850/95 border-white/[0.09] text-fg'
          }`}
        >
          <Icon name={t.kind === 'error' ? 'alert' : 'check'} size={15} className={`mt-0.5 ${t.kind === 'error' ? 'text-danger' : 'text-signal'}`} />
          <span className="flex-1 leading-snug">{t.message}</span>
          <button
            onClick={() => removeToast(t.id)}
            aria-label="Dismiss"
            className="grid place-items-center size-6 rounded-md text-fg-faint hover:text-fg hover:bg-white/[0.06]"
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}
