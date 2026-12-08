import { useState } from 'react'
import { Icon } from '../components/Icon.js'

export function DeployCard({ url, projectName }: { url: string; projectName: string }) {
  const [copied, setCopied] = useState(false)

  function copy() {
    navigator.clipboard.writeText(url).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }).catch(() => undefined)
  }

  return (
    <div className="my-3 rounded-2xl border border-ok/25 bg-[linear-gradient(135deg,rgb(110_231_160/0.09),rgb(110_231_160/0.015))] p-4 animate-rise">
      <div className="flex items-center gap-2.5">
        <span className="grid place-items-center size-8 rounded-lg bg-ok/15 text-ok"><Icon name="rocket" size={16} /></span>
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium text-fg">Deployed</p>
          <p className="text-[12px] text-fg-subtle truncate">{projectName}</p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1.5 rounded-xl bg-ink-950/70 border border-white/[0.06] pl-3 pr-1 h-10">
        <Icon name="globe" size={14} className="text-fg-subtle" />
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-1 min-w-0 truncate font-mono text-[12.5px] text-ok hover:underline underline-offset-2"
        >
          {url.replace(/^https?:\/\//, '')}
        </a>
        <button
          onClick={copy}
          aria-label={copied ? 'Copied' : 'Copy link'}
          className="h-8 flex items-center gap-1.5 px-2.5 rounded-lg text-[12px] text-fg-muted hover:text-fg hover:bg-white/[0.06] transition-colors"
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? 'Copied' : 'Copy'}
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open the deployed site in a new tab"
          className="grid place-items-center size-8 rounded-lg text-fg-muted hover:text-fg hover:bg-white/[0.06] transition-colors"
        >
          <Icon name="external" size={14} />
        </a>
      </div>
    </div>
  )
}
