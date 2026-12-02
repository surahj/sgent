import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/index.js'

export function PreviewPane() {
  const { preview, setPreviewStatus } = useStore()
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  // When the URL changes (new port reported), force the iframe to reload by
  // remounting it via key. Plain src= updates leave the previous page in
  // place until load completes.
  useEffect(() => {
    if (preview.url) setReloadKey((k) => k + 1)
  }, [preview.url])

  function reload() {
    setPreviewStatus('loading')
    setReloadKey((k) => k + 1)
  }

  function openInNewTab() {
    if (preview.url) window.open(preview.url, '_blank', 'noopener,noreferrer')
  }

  return (
    <div className="h-full flex flex-col bg-neutral-900">
      <UrlBar onReload={reload} onOpenInNewTab={openInNewTab} />
      <div className="flex-1 min-h-0 bg-neutral-950 relative">
        {preview.status === 'empty' && <EmptyState />}
        {preview.status === 'crashed' && <CrashedState onRestart={reload} />}
        {(preview.status === 'loading' || preview.status === 'loaded' || preview.status === 'error') &&
          preview.url && (
            <iframe
              key={reloadKey}
              ref={iframeRef}
              src={preview.url}
              title="Preview"
              className="w-full h-full bg-white"
              onLoad={() => setPreviewStatus('loaded')}
              onError={() => setPreviewStatus('error')}
              // Sandbox the iframe defensively: allow the running app to do
              // its thing (scripts, forms, popups, same-origin XHR) but
              // restrict top-level navigation and pointer-lock.
              sandbox="allow-scripts allow-forms allow-popups allow-same-origin allow-modals"
            />
          )}
        {preview.status === 'error' && preview.url && (
          <div className="absolute inset-x-0 top-0 bg-red-950/90 text-red-200 text-xs px-3 py-2 border-b border-red-800">
            Could not load preview.{' '}
            <button onClick={openInNewTab} className="underline hover:text-red-100">
              Open in new tab ↗
            </button>
            {' '}— the browser may have blocked the iframe (mixed content / X-Frame-Options).
          </div>
        )}
      </div>
    </div>
  )
}

function UrlBar({ onReload, onOpenInNewTab }: { onReload: () => void; onOpenInNewTab: () => void }) {
  const { preview } = useStore()
  const isEmpty = preview.status === 'empty' || !preview.url
  const isLoading = preview.status === 'loading'
  const isError = preview.status === 'error'
  const isCrashed = preview.status === 'crashed'

  return (
    <div className="flex items-center gap-2 px-2 py-1.5 border-b border-neutral-800 bg-neutral-900 shrink-0">
      <button
        onClick={onReload}
        disabled={isEmpty}
        className="text-neutral-400 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed text-sm px-1.5 py-0.5"
        title="Reload preview"
        aria-label="Reload preview"
      >
        {isLoading ? '⟳' : '↻'}
      </button>
      <div
        className={`flex-1 text-xs px-2 py-1 rounded font-mono truncate ${
          isEmpty
            ? 'bg-neutral-800 text-neutral-600'
            : isError
              ? 'bg-neutral-800 text-neutral-300 border border-red-700'
              : isCrashed
                ? 'bg-neutral-800 text-neutral-300 border border-orange-700'
                : 'bg-neutral-800 text-neutral-200'
        }`}
        title={preview.url ?? ''}
      >
        {isEmpty
          ? preview.lastReason === 'hibernated' || preview.lastReason === 'restored'
            ? 'Preview stopped — session was idle'
            : 'No preview yet — agent must run a dev server'
          : isCrashed
            ? `${preview.url ?? ''}  ·  server stopped`
            : preview.url}
      </div>
      <button
        onClick={onOpenInNewTab}
        disabled={isEmpty}
        className="text-neutral-400 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed text-xs px-1.5 py-0.5"
        title="Open in new tab"
        aria-label="Open preview in new tab"
      >
        ↗
      </button>
    </div>
  )
}

function EmptyState() {
  const { preview } = useStore()
  const slept = preview.lastReason === 'hibernated' || preview.lastReason === 'restored'
  return (
    <div className="h-full flex items-center justify-center text-neutral-500 text-sm px-6 text-center">
      <div>
        <div className="text-2xl mb-2 opacity-40">⌘</div>
        <p>{slept ? 'Preview stopped while the session was idle.' : 'No preview yet.'}</p>
        <p className="text-xs mt-1 text-neutral-600">
          {slept
            ? 'Your files are saved. The dev server restarts when the session wakes up — this pane updates when it’s back. If it doesn’t come back, ask the agent to start it.'
            : 'Ask the agent to start a dev server — once a port opens, the preview will appear here.'}
        </p>
      </div>
    </div>
  )
}

function CrashedState({ onRestart }: { onRestart: () => void }) {
  return (
    <div className="h-full flex items-center justify-center text-neutral-400 text-sm px-6 text-center">
      <div>
        <div className="text-2xl mb-2 text-orange-400">⚠</div>
        <p>Dev server stopped.</p>
        <button
          onClick={onRestart}
          className="mt-3 text-xs bg-neutral-800 hover:bg-neutral-700 text-white px-3 py-1 rounded"
        >
          Retry
        </button>
      </div>
    </div>
  )
}
