import { useEffect, useState } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { useStore } from '../store/index.js'
import { ChatColumn } from './ChatColumn.js'
import { Home } from './Home.js'
import { Sidebar } from './Sidebar.js'
import { Workspace } from './Workspace.js'

const SIDEBAR_KEY = 'sgent:sidebar-hidden'
/** Below this width the sidebar becomes a slide-over drawer. */
const NARROW = '(max-width: 1100px)'

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const on = () => setMatches(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return matches
}

/**
 * Chat-first layout: sessions on the left, the conversation in the middle,
 * and the workspace (preview, code, terminal) on the right.
 * `sessionId` is the session the URL asks for (null on the home page).
 */
export function Shell({ sessionId = null }: { sessionId?: string | null }) {
  const { current } = useStore()
  const narrow = useMediaQuery(NARROW)
  // Wide: a docked sidebar the user can hide (remembered). Narrow: a drawer, closed by default.
  const [dockHidden, setDockHidden] = useState(() => localStorage.getItem(SIDEBAR_KEY) === '1')
  const [drawerOpen, setDrawerOpen] = useState(false)
  useEffect(() => { localStorage.setItem(SIDEBAR_KEY, dockHidden ? '1' : '0') }, [dockHidden])
  // Picking a session closes the drawer.
  useEffect(() => { setDrawerOpen(false) }, [sessionId])
  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerOpen])

  const sidebarHidden = narrow ? !drawerOpen : dockHidden
  const showSidebar = () => (narrow ? setDrawerOpen(true) : setDockHidden(false))
  const hideSidebar = () => (narrow ? setDrawerOpen(false) : setDockHidden(true))
  const opening = sessionId !== null && current?.id !== sessionId

  return (
    <div className="h-screen flex bg-ink-950 grain text-fg overflow-hidden">
      {!narrow && !dockHidden && (
        <div className="w-[264px] shrink-0 h-full">
          <Sidebar onCollapse={hideSidebar} />
        </div>
      )}
      {narrow && drawerOpen && (
        <div className="fixed inset-0 z-40 flex animate-fade">
          <div className="w-[284px] max-w-[85vw] h-full shadow-[24px_0_60px_-20px_rgb(0_0_0/0.9)] animate-rise">
            <Sidebar onCollapse={hideSidebar} />
          </div>
          <button className="flex-1 bg-black/55 backdrop-blur-[1px]" aria-label="Close sidebar" onClick={hideSidebar} />
        </div>
      )}
      <main className="flex-1 min-w-0 h-full">
        {sessionId === null ? (
          <Home sidebarHidden={sidebarHidden} onShowSidebar={showSidebar} />
        ) : opening ? (
          <div className="h-full grid place-items-center" role="status" aria-label="Opening session">
            <span className="size-5 rounded-full border-2 border-signal/80 border-t-transparent animate-spin" />
          </div>
        ) : (
          <PanelGroup direction="horizontal" autoSaveId="shell-v2" className="h-full">
            <Panel defaultSize={42} minSize={28} maxSize={64} id="chat" order={1}>
              <ChatColumn sidebarHidden={sidebarHidden} onShowSidebar={showSidebar} />
            </Panel>
            <PanelResizeHandle
              className="relative w-px bg-white/[0.06] hover:bg-signal/50 data-[resize-handle-state=drag]:bg-signal transition-colors after:absolute after:inset-y-0 after:-inset-x-1.5 after:content-['']"
              aria-label="Resize chat and workspace"
            />
            <Panel defaultSize={58} minSize={30} id="workspace" order={2}>
              <Workspace />
            </Panel>
          </PanelGroup>
        )}
      </main>
    </div>
  )
}
