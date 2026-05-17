import { useState } from 'react'

interface Props {
  url: string
  projectName: string
}

export function DeployCard({ url, projectName }: Props) {
  const [copied, setCopied] = useState(false)

  function copy() {
    navigator.clipboard.writeText(url).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }).catch(() => undefined)
  }

  return (
    <div className="rounded-lg border border-green-800 bg-green-950/40 px-4 py-3 mb-3 text-sm">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-green-400 font-medium">Deployed</span>
        <span className="text-neutral-500">·</span>
        <span className="text-neutral-400">{projectName}</span>
      </div>
      <div className="flex items-center gap-2">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-green-300 hover:text-green-200 underline underline-offset-2 truncate flex-1 min-w-0"
        >
          {url}
        </a>
        <button
          onClick={copy}
          className="shrink-0 text-xs px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition-colors"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 text-xs px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 transition-colors"
          aria-label="Open in new tab"
        >
          ↗
        </a>
      </div>
    </div>
  )
}
