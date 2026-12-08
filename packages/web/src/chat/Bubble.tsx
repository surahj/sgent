import { Suspense, lazy } from 'react'
import type { Components } from 'react-markdown'

const mdComponents: Components = {
  code({ children, className }) {
    if (className?.startsWith('language-')) {
      return <code className="block font-mono text-[12.5px] leading-relaxed text-fg">{children}</code>
    }
    return <code className="font-mono text-[12.5px] text-signal/90 bg-white/[0.05] border border-white/[0.06] px-1 py-px rounded-[5px]">{children}</code>
  },
  pre({ children }) {
    return <pre className="my-3 overflow-x-auto rounded-xl bg-ink-950 border border-white/[0.06] px-4 py-3">{children}</pre>
  },
  p({ children }) { return <p className="mb-3 last:mb-0">{children}</p> },
  ul({ children }) { return <ul className="mb-3 last:mb-0 space-y-1 pl-5 list-disc marker:text-fg-faint">{children}</ul> },
  ol({ children }) { return <ol className="mb-3 last:mb-0 space-y-1 pl-5 list-decimal marker:text-fg-faint">{children}</ol> },
  h1({ children }) { return <h3 className="mt-4 mb-2 text-[15px] font-semibold text-fg">{children}</h3> },
  h2({ children }) { return <h3 className="mt-4 mb-2 text-[15px] font-semibold text-fg">{children}</h3> },
  h3({ children }) { return <h4 className="mt-3 mb-1.5 text-[14px] font-semibold text-fg">{children}</h4> },
  strong({ children }) { return <strong className="font-semibold text-fg">{children}</strong> },
  a({ href, children }) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-signal underline decoration-signal/35 underline-offset-[3px] hover:decoration-signal break-all">
        {children}
      </a>
    )
  },
  blockquote({ children }) { return <blockquote className="my-3 border-l-2 border-white/10 pl-3 text-fg-muted">{children}</blockquote> },
  table({ children }) { return <div className="my-3 overflow-x-auto"><table className="text-[13px] border-collapse">{children}</table></div> },
  th({ children }) { return <th className="text-left font-medium text-fg px-3 py-1.5 border-b border-white/10">{children}</th> },
  td({ children }) { return <td className="px-3 py-1.5 border-b border-white/[0.05] text-fg-muted">{children}</td> },
}

// Lazy-loaded to keep the initial bundle lean.
const Md = lazy(async () => {
  const [{ default: ReactMarkdown }, { default: remarkGfm }] = await Promise.all([
    import('react-markdown'),
    import('remark-gfm'),
  ])
  const C = ({ text }: { text: string }) => (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>{text}</ReactMarkdown>
  )
  return { default: C }
})

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end mt-2 mb-5 animate-rise">
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-ink-800 border border-white/[0.07] px-4 py-2.5 text-[14px] leading-relaxed text-fg whitespace-pre-wrap break-words">
        {text}
      </div>
    </div>
  )
}

export function AssistantBubble({ text, streaming }: { text: string; streaming: boolean }) {
  if (!text && !streaming) return null
  return (
    <div className="mb-4 text-[14px] leading-[1.7] text-fg/90">
      <Suspense fallback={<span className="whitespace-pre-wrap">{text}</span>}>
        <Md text={text} />
      </Suspense>
      {streaming && <span className="inline-block w-[7px] h-[15px] ml-0.5 -mb-[2px] rounded-[2px] bg-signal animate-breathe" aria-hidden="true" />}
    </div>
  )
}
