import { useStore } from '../store/index.js'

export function Toasts() {
  const { toasts, removeToast } = useStore()
  if (toasts.length === 0) return null
  return (
    <div className="fixed bottom-4 right-4 flex flex-col gap-2 z-50">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`flex items-center gap-3 px-4 py-3 rounded-lg shadow-lg text-sm text-white max-w-sm ${
            t.kind === 'error' ? 'bg-red-700' : 'bg-neutral-700'
          }`}
        >
          <span className="flex-1">{t.message}</span>
          <button onClick={() => removeToast(t.id)} className="text-white/60 hover:text-white">✕</button>
        </div>
      ))}
    </div>
  )
}
