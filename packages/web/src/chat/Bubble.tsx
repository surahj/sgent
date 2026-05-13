import { Suspense, lazy } from 'react'
import type { Components } from 'react-markdown'

const mdComponents: Components = {
  code({ children, className }) {
    if (className?.startsWith('language-')) {
      return (
        <code className="block bg-neutral-950 text-green-400 text-xs p-3 rounded overflow-x-auto font-mono my-2">
          {children}
        </code>
      )
    }
    return <code className="bg-neutral-800 text-blue-300 text-xs px-1 rounded font-mono">{children}</code>
  },
  pre({ children }) { return <pre className="overflow-x-auto">{children}</pre> },
  p({ children }) { return <p className="mb-2 last:mb-0">{children}</p> },
  ul({ children }) { return <ul className="list-disc list-inside mb-2 space-y-0.5">{children}</ul> },
  ol({ children }) { return <ol className="list-decimal list-inside mb-2 space-y-0.5">{children}</ol> },
  a({ href, children }) {
    return <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-400 underline">{children}</a>
  },
}

// Lazy-loaded to keep initial bundle lean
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

// ── Bubbles ───────────────────────────────────────────────────────────────────

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="flex justify-end mb-3">
      <div className="max-w-[80%] bg-blue-600 text-white text-sm px-3 py-2 rounded-2xl rounded-tr-sm whitespace-pre-wrap break-words">
        {text}
      </div>
    </div>
  )
}

export function AssistantBubble({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <div className="flex justify-start mb-3">
      <div className="max-w-[90%] text-neutral-200 text-sm leading-relaxed">
        <Suspense fallback={<span className="whitespace-pre-wrap">{text}</span>}>
          <Md text={text} />
        </Suspense>
        {streaming && (
          <span className="inline-block w-0.5 h-3.5 bg-neutral-400 ml-0.5 animate-pulse align-middle" />
        )}
      </div>
    </div>
  )
}
