import { useRef, useEffect } from 'react'
import { useStore } from '../store/index.js'

export function Composer() {
  const { status, sendMessage, abort, current } = useStore()
  const ref = useRef<HTMLTextAreaElement>(null)
  const streaming = status === 'streaming'

  useEffect(() => {
    if (ref.current) {
      ref.current.style.height = 'auto'
      ref.current.style.height = `${Math.min(ref.current.scrollHeight, 160)}px`
    }
  })

  function submit() {
    const el = ref.current
    if (!el) return
    const text = el.value.trim()
    if (!text || streaming) return
    void sendMessage(text)
    el.value = ''
    el.style.height = 'auto'
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  if (!current) return null

  return (
    <div className="border-t border-neutral-800 p-3 flex gap-2 items-end">
      <textarea
        ref={ref}
        rows={1}
        disabled={streaming}
        placeholder="Message…"
        onKeyDown={onKeyDown}
        className="flex-1 resize-none bg-neutral-800 text-neutral-200 text-sm rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-500 placeholder-neutral-600 disabled:opacity-50"
      />
      {streaming ? (
        <button
          onClick={abort}
          className="shrink-0 px-3 py-2 bg-red-700 hover:bg-red-600 text-white text-xs rounded-lg"
        >
          Stop
        </button>
      ) : (
        <button
          onClick={submit}
          className="shrink-0 px-3 py-2 bg-blue-600 hover:bg-blue-500 text-white text-xs rounded-lg"
        >
          Send
        </button>
      )}
    </div>
  )
}
