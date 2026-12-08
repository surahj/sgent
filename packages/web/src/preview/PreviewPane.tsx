import { useEffect, useRef, useState } from 'react'
import { Icon } from '../components/Icon.js'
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
    <div className="h-full flex flex-col bg-ink-950">
      <UrlBar onReload={reload} onOpenInNewTab={openInNewTab} />
      <div className="flex-1 min-h-0 relative p-2 pt-0">
        <div className="relative h-full rounded-xl overflow-hidden border border-white/[0.06] bg-ink-900">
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
          {preview.status === 'loading' && preview.url && (
            <div className="absolute inset-x-0 top-0 h-0.5 overflow-hidden" aria-hidden="true">
              <div className="h-full w-1/3 bg-signal/80 animate-scan" />
            </div>
          )}
          {preview.status === 'error' && preview.url && (
            <div className="absolute inset-x-3 top-3 flex items-start gap-2 rounded-xl border border-danger/25 bg-ink-850/95 backdrop-blur px-3 py-2.5 text-[12.5px] text-fg-muted shadow-lg">
              <Icon name="alert" size={15} className="text-danger mt-0.5" />
              <span className="flex-1">
                The preview couldn’t load here — the browser may have blocked the frame.{' '}
                <button onClick={openInNewTab} className="text-signal underline underline-offset-2">Open it in a new tab</button>
              </span>
            </div>
          )}
        </div>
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
  const slept = preview.lastReason === 'hibernated' || preview.lastReason === 'restored'

  let host = ''
  let path = ''
  if (preview.url) {
    try {
      const u = new URL(preview.url)
      host = u.host
      path = u.pathname === '/' ? '' : u.pathname
    } catch {
      host = preview.url
    }
  }

  return (
    <div className="h-12 shrink-0 flex items-center gap-1.5 px-2">
      <button
        onClick={onReload}
        disabled={isEmpty}
        className="grid place-items-center size-8 rounded-lg text-fg-subtle hover:text-fg hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
        title="Reload preview"
        aria-label="Reload preview"
      >
        <Icon name="refresh" size={15} className={isLoading ? 'animate-spin [animation-duration:1.2s]' : ''} />
      </button>
      <div
        className={`flex-1 min-w-0 h-8 flex items-center gap-2 px-3 rounded-lg border text-[12px] ${
          isError ? 'border-danger/30' : isCrashed ? 'border-warn/30' : 'border-white/[0.06]'
        } bg-ink-900`}
        title={preview.url ?? ''}
      >
        <span
          className={`size-1.5 rounded-full shrink-0 ${
            isEmpty ? 'bg-fg-faint' : isCrashed ? 'bg-warn' : isError ? 'bg-danger' : isLoading ? 'bg-signal animate-breathe' : 'bg-ok'
          }`}
          aria-hidden="true"
        />
        {isEmpty ? (
          <span className="truncate text-fg-faint">{slept ? 'Stopped while the session was asleep' : 'No dev server running'}</span>
        ) : (
          <span className="truncate font-mono">
            <span className="text-fg-muted">{host}</span>
            <span className="text-fg-faint">{path}</span>
            {isCrashed && <span className="ml-2 text-warn">· server stopped</span>}
          </span>
        )}
        {preview.port && !isEmpty && (
          <span className="ml-auto shrink-0 rounded-md bg-white/[0.05] px-1.5 py-px font-mono text-[10.5px] text-fg-subtle">:{preview.port}</span>
        )}
      </div>
      <button
        onClick={onOpenInNewTab}
        disabled={isEmpty}
        className="grid place-items-center size-8 rounded-lg text-fg-subtle hover:text-fg hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
        title="Open in new tab"
        aria-label="Open preview in new tab"
      >
        <Icon name="external" size={15} />
      </button>
    </div>
  )
}

function EmptyState() {
  const { preview } = useStore()
  const slept = preview.lastReason === 'hibernated' || preview.lastReason === 'restored'
  return (
    <div className="h-full grid place-items-center px-8 text-center bg-[radial-gradient(60%_50%_at_50%_45%,rgb(200_245_96/0.045),transparent)]">
      <div className="max-w-[340px] animate-fade">
        <div className="mx-auto mb-5 grid place-items-center size-14 rounded-2xl border border-white/[0.08] bg-ink-850 text-fg-subtle">
          <Icon name={slept ? 'moon' : 'eye'} size={22} />
        </div>
        <p className="font-display text-[24px] leading-tight text-fg">{slept ? 'Resting.' : 'Nothing running yet.'}</p>
        <p className="mt-2 text-[13px] leading-relaxed text-fg-subtle">
          {slept
            ? 'Your files are saved. Dev servers restart when the session wakes up, and this pane follows. If one doesn’t come back, ask the agent to start it.'
            : 'When the agent starts a dev server, the live app appears here — on any port, with hot reload.'}
        </p>
      </div>
    </div>
  )
}

function CrashedState({ onRestart }: { onRestart: () => void }) {
  return (
    <div className="h-full grid place-items-center px-8 text-center">
      <div className="max-w-[320px] animate-fade">
        <div className="mx-auto mb-5 grid place-items-center size-14 rounded-2xl border border-warn/25 bg-warn/[0.06] text-warn">
          <Icon name="alert" size={22} />
        </div>
        <p className="font-display text-[24px] leading-tight text-fg">The dev server stopped.</p>
        <p className="mt-2 text-[13px] leading-relaxed text-fg-subtle">Try again, or ask the agent to look at the logs and restart it.</p>
        <button
          onClick={onRestart}
          className="mt-5 h-8 inline-flex items-center gap-1.5 px-3.5 rounded-lg text-[12.5px] text-fg bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] transition-colors"
        >
          <Icon name="refresh" size={14} />
          Retry
        </button>
      </div>
    </div>
  )
}
