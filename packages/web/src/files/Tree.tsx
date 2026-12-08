import { useEffect } from 'react'
import { Icon } from '../components/Icon.js'
import { useStore } from '../store/index.js'
import type { DirEntry } from '../lib/types.js'

const WORKSPACE = '/workspace'

function TreeNode({ path, entry, depth }: { path: string; entry: DirEntry; depth: number }) {
  const { tree, activeFile, loadDir, collapseDir, openFile } = useStore()
  const isDir = entry.kind === 'dir'
  const isExpanded = isDir && path in tree
  const children = tree[path] ?? []
  const active = activeFile === path

  function handleClick() {
    if (isDir) {
      if (isExpanded) collapseDir(path)
      else void loadDir(path)
    } else {
      void openFile(path)
    }
  }

  return (
    <div>
      <div
        role="treeitem"
        aria-expanded={isDir ? isExpanded : undefined}
        aria-selected={active}
        tabIndex={0}
        onClick={handleClick}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick() } }}
        className={`relative flex items-center gap-1.5 h-7 pr-2 mx-1.5 rounded-md cursor-pointer select-none text-[13px] transition-colors ${
          active ? 'bg-signal/[0.09] text-fg' : 'text-fg-muted hover:bg-white/[0.04] hover:text-fg'
        }`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
      >
        {Array.from({ length: depth }, (_, i) => (
          <span key={i} className="absolute top-0 bottom-0 w-px bg-white/[0.05]" style={{ left: `${14 + i * 14}px` }} aria-hidden="true" />
        ))}
        <span className="w-3 grid place-items-center text-fg-faint">
          {isDir && <Icon name={isExpanded ? 'chevronDown' : 'chevronRight'} size={12} strokeWidth={2} />}
        </span>
        <Icon name={isDir ? 'folder' : 'file'} size={14} className={isDir ? 'text-fg-subtle' : active ? 'text-signal' : 'text-fg-faint'} />
        <span className="truncate">{entry.name}</span>
      </div>
      {isExpanded && children.map((child) => (
        <TreeNode key={child.name} path={`${path}/${child.name}`} entry={child} depth={depth + 1} />
      ))}
    </div>
  )
}

export function FileTree() {
  const { current, loadDir, tree } = useStore()
  const rootEntries = tree[WORKSPACE]

  useEffect(() => {
    if (current) void loadDir(WORKSPACE)
  }, [current?.id])

  if (!current) return null
  if (!rootEntries) {
    return (
      <div className="px-4 py-2 space-y-2" aria-label="Loading files">
        {[70, 52, 84, 46].map((w, i) => (
          <div key={i} className="h-3 rounded bg-white/[0.04] animate-pulse" style={{ width: `${w}%` }} />
        ))}
      </div>
    )
  }
  if (rootEntries.length === 0) {
    return (
      <div className="px-4 py-3">
        <p className="text-[12.5px] leading-relaxed text-fg-subtle">The workspace is empty. Files the agent creates show up here.</p>
        <button
          onClick={() => void loadDir(WORKSPACE)}
          className="mt-2 h-7 inline-flex items-center gap-1.5 px-2 -ml-2 rounded-md text-[12px] text-fg-muted hover:text-fg hover:bg-white/[0.05]"
        >
          <Icon name="refresh" size={13} />
          Refresh
        </button>
      </div>
    )
  }

  return (
    <div role="tree" aria-label="Workspace files" className="flex-1 min-h-0 overflow-y-auto pb-3">
      {rootEntries.map((entry) => (
        <TreeNode key={entry.name} path={`${WORKSPACE}/${entry.name}`} entry={entry} depth={0} />
      ))}
    </div>
  )
}
