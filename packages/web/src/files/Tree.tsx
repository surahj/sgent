import { useEffect } from 'react'
import { useStore } from '../store/index.js'
import type { DirEntry } from '../lib/types.js'

const WORKSPACE = '/workspace'

interface TreeNodeProps {
  path: string
  entry: DirEntry
  depth: number
}

function TreeNode({ path, entry, depth }: TreeNodeProps) {
  const { tree, activeFile, loadDir, collapseDir, openFile } = useStore()
  const isExpanded = entry.kind === 'dir' && path in tree
  const children = tree[path] ?? []

  function handleClick() {
    if (entry.kind === 'dir') {
      if (isExpanded) collapseDir(path)
      else void loadDir(path)
    } else {
      void openFile(path)
    }
  }

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        onClick={handleClick}
        onKeyDown={(e) => { if (e.key === 'Enter') handleClick() }}
        className={`flex items-center gap-1 py-0.5 cursor-pointer hover:bg-neutral-700 text-sm select-none ${
          activeFile === path ? 'bg-neutral-700 text-white' : 'text-neutral-300'
        }`}
        style={{ paddingLeft: `${(depth + 1) * 12}px` }}
      >
        <span className="shrink-0 text-neutral-500 text-xs w-3">
          {entry.kind === 'dir' ? (isExpanded ? '▾' : '▸') : ''}
        </span>
        <span className="truncate">{entry.name}</span>
      </div>
      {isExpanded && children.map((child) => (
        <TreeNode
          key={child.name}
          path={`${path}/${child.name}`}
          entry={child}
          depth={depth + 1}
        />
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

  if (!current) {
    return <p className="text-xs text-neutral-600 italic p-3">No session</p>
  }
  if (!rootEntries) {
    return <p className="text-xs text-neutral-600 italic p-3">Loading…</p>
  }
  if (rootEntries.length === 0) {
    return (
      <div className="p-3">
        <p className="text-xs text-neutral-600 italic">Empty workspace</p>
        <button
          onClick={() => void loadDir(WORKSPACE)}
          className="mt-1 text-xs text-neutral-500 hover:text-neutral-300 underline"
        >
          Refresh
        </button>
      </div>
    )
  }

  return (
    <div className="overflow-y-auto">
      {rootEntries.map((entry) => (
        <TreeNode
          key={entry.name}
          path={`${WORKSPACE}/${entry.name}`}
          entry={entry}
          depth={0}
        />
      ))}
    </div>
  )
}
