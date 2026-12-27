import { randomUUID } from '../lib/uuid.js'
import { create } from 'zustand'
import type { SessionDto, SessionDetailDto, AgentEvent, PermissionPromptDto, PermissionDecision, UserMessageEvent, DirEntry, OpenFile, PtyTab, PreviewUnavailableReason } from '../lib/types.js'
import { wsClient, agentEventFromWire, promptFromWire } from '../lib/ws.js'
import { writeToPty, disposePty } from '../terminal/ptyRegistry.js'
import { historyEventsFromMessages } from '../lib/history.js'

// Track WS listener cleanup functions to avoid leaks across selectSession calls
let wsCleanups: (() => void)[] = []
// Monotonic token — incremented on every selectSession start; each call abandons
// if a newer call has already incremented it, preventing duplicate listeners.
let selectToken = 0

// ── Toast (hand-rolled ~30 lines) ────────────────────────────────────────────

export interface Toast {
  id: string
  message: string
  kind: 'info' | 'error'
}

interface ToastSlice {
  toasts: Toast[]
  addToast: (message: string, kind?: Toast['kind']) => void
  removeToast: (id: string) => void
}

// ── Auth ──────────────────────────────────────────────────────────────────────

interface AuthSlice {
  authenticated: boolean | null
  bootstrap: () => Promise<void>
  login: (password: string) => Promise<{ ok: boolean; error?: string; retryAfter?: number }>
  logout: () => Promise<void>
}

// ── Sessions ──────────────────────────────────────────────────────────────────

interface SessionSlice {
  current: SessionDto | null
  sessions: SessionDto[]
  events: (AgentEvent | UserMessageEvent)[]
  pendingPrompt: PermissionPromptDto | null
  status: 'idle' | 'streaming' | 'error'
  refreshList: () => Promise<void>
  /** Resolves false when the session doesn't exist. */
  selectSession: (id: string) => Promise<boolean>
  newSession: (title?: string) => Promise<string>
  sendMessage: (content: string) => Promise<void>
  abort: () => void
  decidePermission: (decision: PermissionDecision, pattern?: string) => void
  renameSession: (id: string, title: string) => Promise<void>
  deleteSession: (id: string) => Promise<string | null>
  /** Forget the conversation; files, sandbox and previews stay. */
  clearChat: (id: string) => Promise<boolean>
  setPermissionMode: (mode: SessionDto['permissionMode']) => Promise<void>
}

// ── PTY ───────────────────────────────────────────────────────────────────────

interface PtySlice {
  terminals: PtyTab[]
  activePtyId: string | null
  openTerminal: (cwd?: string) => void
  closeTerminal: (ptyId: string) => void
  setActivePty: (ptyId: string) => void
  removePty: (ptyId: string) => void
}

// ── Files ─────────────────────────────────────────────────────────────────────

interface FilesSlice {
  tree: Record<string, DirEntry[]>   // dir path → children (presence = expanded)
  openFiles: OpenFile[]
  activeFile: string | null
  loadDir: (path: string) => Promise<void>
  collapseDir: (path: string) => void
  openFile: (path: string) => Promise<void>
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
  updateContent: (path: string, content: string) => void
  saveFile: (path: string, content: string) => Promise<void>
  onFileChanged: (path: string) => void
  renameFile: (from: string, to: string) => Promise<void>
  removeFile: (path: string) => Promise<void>
}

export type PreviewStatus = 'empty' | 'loading' | 'loaded' | 'error' | 'crashed'
export type CenterTab = 'preview' | 'code' | 'terminal'

interface PreviewSlice {
  preview: {
    // Same-origin URL the iframe loads. Empty until preview:available fires.
    url: string | null
    // Dev-server port reported by the agent.
    port: number | null
    status: PreviewStatus
    // When set, the user has seen the latest update — used to drive the
    // blue-dot indicator on the Preview tab when they're on another tab.
    unread: boolean
    // 'restored' / 'crashed' / 'stopped' — drives the URL bar copy.
    lastReason: PreviewUnavailableReason | null
  }
  centerTab: CenterTab
  setCenterTab: (tab: CenterTab) => void
  onPreviewAvailable: (port: number, url: string) => void
  onPreviewUnavailable: (port: number, reason: PreviewUnavailableReason) => void
  setPreviewStatus: (status: PreviewStatus) => void
  resetPreview: () => void
}

// ── Combined store ────────────────────────────────────────────────────────────

type Store = ToastSlice & AuthSlice & SessionSlice & PtySlice & FilesSlice & PreviewSlice

let toastSeq = 0

export const useStore = create<Store>((set, get) => ({
  // ── Toast ──
  toasts: [],
  addToast(message, kind = 'info') {
    const id = String(++toastSeq)
    set((s) => ({ toasts: [...s.toasts, { id, message, kind }] }))
    setTimeout(() => get().removeToast(id), 5000)
  },
  removeToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
  },

  // ── Auth ──
  authenticated: null,
  async bootstrap() {
    try {
      const res = await fetch('/api/me')
      if (res.ok) {
        const body = await res.json() as { authenticated: boolean }
        set({ authenticated: body.authenticated })
      } else {
        set({ authenticated: false })
      }
    } catch {
      set({ authenticated: false })
    }
  },
  async login(password) {
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
      if (res.ok) {
        set({ authenticated: true })
        return { ok: true }
      }
      if (res.status === 429) {
        const retryAfter = parseInt(res.headers.get('Retry-After') ?? '60', 10)
        return { ok: false, error: 'Too many attempts', retryAfter }
      }
      if (res.status >= 500) {
        // Vite proxy returns 5xx when the backend isn't reachable yet (race on
        // boot) or has crashed. Don't mislabel that as a bad password.
        return { ok: false, error: 'Server unreachable — is the backend running?' }
      }
      return { ok: false, error: 'Invalid password' }
    } catch {
      return { ok: false, error: 'Network error' }
    }
  },
  async logout() {
    await fetch('/api/logout', { method: 'POST' }).catch(() => undefined)
    set({ authenticated: false, current: null, sessions: [], events: [] })
    wsClient.disconnect()
  },

  // ── Sessions ──
  current: null,
  sessions: [],
  events: [] as (AgentEvent | UserMessageEvent)[],
  pendingPrompt: null,
  status: 'idle',

  async refreshList() {
    try {
      const res = await fetch('/api/sessions')
      if (res.ok) {
        const list = await res.json() as SessionDto[]
        set({ sessions: list })
      }
    } catch {
      get().addToast('Failed to load sessions', 'error')
    }
  },

  async selectSession(id) {
    if (get().current?.id === id) return true

    // Grab a token before the first await. If a concurrent call increments
    // selectToken, we detect staleness after each await and bail out.
    const myToken = ++selectToken
    wsCleanups.forEach(fn => fn())
    wsCleanups = []

    const res = await fetch(`/api/sessions/${id}`)
    if (myToken !== selectToken) return true   // superseded by a newer selectSession call
    if (!res.ok) { get().addToast('Session not found', 'error'); return false }
    const s = await res.json() as SessionDetailDto
    if (myToken !== selectToken) return true   // check again after second await
    const historyEvents = historyEventsFromMessages(s.messages ?? [])
    set({
      current: s as unknown as SessionDto,
      events: historyEvents as (AgentEvent | UserMessageEvent)[],
      pendingPrompt: null,
      status: 'idle',
      tree: {},
      openFiles: [],
      activeFile: null,
      terminals: [],
      activePtyId: null,
      preview: { url: null, port: null, status: 'empty', unread: false, lastReason: null },
      centerTab: 'preview',
    })

    // Connect from 0 so buffered preview events still restore the preview
    // pane, but events up to historyEventId are already in the REST history:
    // rendering them again duplicated whole turns, and re-firing their
    // toasts/prompts resurrected stale UI.
    let historyEventId = s.historyEventId ?? 0
    const inHistory = (ev: { eventId: number }) => ev.eventId <= historyEventId

    // A backend restart renumbers WS events from 1, so the automatic
    // reconnect (since=<old id>) skips the new server's first events — e.g.
    // the preview:available it publishes for a dev server that survived —
    // and the old cursor would hide more. On a new server instance, reload
    // history and replay its buffer from scratch.
    let serverStartedAt: number | null = null
    const resync = async () => {
      const token = selectToken
      const r = await fetch(`/api/sessions/${id}`).catch(() => null)
      if (token !== selectToken || !r?.ok) return
      const fresh = await r.json() as SessionDetailDto
      if (token !== selectToken) return
      historyEventId = fresh.historyEventId ?? 0
      set({
        events: historyEventsFromMessages(fresh.messages ?? []) as (AgentEvent | UserMessageEvent)[],
        pendingPrompt: null,
        status: 'idle',
        preview: { url: null, port: null, status: 'empty', unread: false, lastReason: null },
      })
      wsClient.disconnect()
      wsClient.connect(id)
    }
    wsCleanups.push(wsClient.on('hello', (ev) => {
      const restarted = serverStartedAt !== null && ev.serverStartedAt !== serverStartedAt
      serverStartedAt = ev.serverStartedAt
      if (restarted) void resync()
    }))

    wsClient.disconnect()
    wsClient.connect(id)
    // Opening a session can wake it; refresh the sidebar's statuses shortly after.
    setTimeout(() => { if (myToken === selectToken) void get().refreshList() }, 4000)

    wsCleanups.push(wsClient.on('agent', (ev) => {
      const event = agentEventFromWire(ev)
      if (inHistory(ev)) {
        if (event.type === 'preview:available') {
          const e = event as Extract<AgentEvent, { type: 'preview:available' }>
          get().onPreviewAvailable(e.port, e.url)
        }
        if (event.type === 'preview:unavailable') {
          const e = event as Extract<AgentEvent, { type: 'preview:unavailable' }>
          get().onPreviewUnavailable(e.port, e.reason)
        }
        return
      }
      set((st) => ({ events: [...st.events, event] }))
      if (event.type === 'terminal') {
        // A prompt can't outlive its turn: one that expired (no answer in
        // 5 min) or was cut short by Stop stayed on screen, answering nothing.
        set({ status: 'idle', pendingPrompt: null })
        void get().refreshList() // status and order in the sidebar
        const reason = event.reason as { type?: string } | undefined
        if (reason?.type === 'compression_circuit_open') {
          get().addToast(
            'Context compression failed 3 times — start a new session to continue.',
            'error',
          )
        }
      }
      if (event.type === 'context:compressed') {
        const e = event as Extract<AgentEvent, { type: 'context:compressed' }>
        get().addToast(
          `Context compressed (${e.messagesCompressed} messages summarized)`,
          'info',
        )
      }
      if (event.type === 'preview:available') {
        const e = event as Extract<AgentEvent, { type: 'preview:available' }>
        get().onPreviewAvailable(e.port, e.url)
      }
      if (event.type === 'preview:unavailable') {
        const e = event as Extract<AgentEvent, { type: 'preview:unavailable' }>
        get().onPreviewUnavailable(e.port, e.reason)
      }
    }))
    wsCleanups.push(wsClient.on('permission:prompt', (ev) => {
      if (inHistory(ev)) return // answered in an earlier turn
      set({ pendingPrompt: promptFromWire(ev) })
    }))
    wsCleanups.push(wsClient.on('error', (ev) => {
      if (inHistory(ev)) return
      if (!ev.recoverable) get().addToast(ev.message, 'error')
    }))
    wsCleanups.push(wsClient.on('file:changed', (ev) => {
      if (inHistory(ev)) return // the tree loads fresh for a newly selected session
      get().onFileChanged(ev.path)
      // Collect every ancestor path between the changed file and /workspace
      const ancestors: string[] = []
      let p = ev.path
      while (p.lastIndexOf('/') > 0) {
        p = p.substring(0, p.lastIndexOf('/'))
        ancestors.push(p)
      }
      if (!ancestors.includes('/workspace')) ancestors.push('/workspace')
      // Only reload dirs that are already loaded — if /workspace isn't loaded yet,
      // skip it (the FileTree useEffect will load it when current is set)
      const toReload = ancestors.filter((dir) => dir in get().tree)
      set((st) => {
        const next = { ...st.tree }
        for (const dir of toReload) { delete next[dir] }
        return { tree: next }
      })
      for (const dir of toReload) void get().loadDir(dir)
    }))
    // Terminals are reset on select; buffered output belongs to PTYs this
    // page never opened.
    wsCleanups.push(wsClient.on('pty:output', (ev) => {
      if (inHistory(ev)) return
      writeToPty(ev.ptyId, ev.data)
    }))
    wsCleanups.push(wsClient.on('pty:exit', (ev) => {
      if (inHistory(ev)) return
      disposePty(ev.ptyId)
      set((st) => ({
        terminals: st.terminals.map((t) =>
          t.ptyId === ev.ptyId ? { ...t, exited: true } : t,
        ),
        activePtyId: st.activePtyId,
      }))
    }))
    wsCleanups.push(wsClient.on('pty:error', (ev) => {
      if (inHistory(ev)) return
      disposePty(ev.ptyId)
      get().addToast(ev.message, 'error')
      set((st) => {
        const terminals = st.terminals.filter((t) => t.ptyId !== ev.ptyId)
        const activePtyId = st.activePtyId === ev.ptyId
          ? (terminals[terminals.length - 1]?.ptyId ?? null)
          : st.activePtyId
        return { terminals, activePtyId }
      })
    }))
    wsCleanups.push(wsClient.on('session:cleared', (ev) => {
      if (inHistory(ev) || get().current?.id !== ev.sessionId) return
      set({ events: [], pendingPrompt: null })
    }))
    wsCleanups.push(wsClient.on('session:renamed', (ev) => {
      set((st) => ({
        sessions: st.sessions.map((s) => s.id === ev.sessionId ? { ...s, title: ev.title } : s),
        current: st.current?.id === ev.sessionId ? { ...st.current, title: ev.title } : st.current,
      }))
    }))
    return true
  },

  async newSession(title) {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    })
    if (!res.ok) { get().addToast('Failed to create session', 'error'); return '' }
    const s = await res.json() as SessionDto
    set((st) => ({ sessions: [s, ...st.sessions] }))
    await get().selectSession(s.id)
    return s.id
  },

  async sendMessage(content) {
    set((st) => ({
      status: 'streaming',
      events: [...st.events, { type: 'user:message', text: content } satisfies UserMessageEvent],
    }))
    wsClient.send({ type: 'user:message', content })
  },

  abort() {
    wsClient.send({ type: 'agent:abort' })
    set({ status: 'idle' })
  },

  async renameSession(id, title) {
    const cleanTitle = title.trim() || 'Untitled session'
    try {
      const res = await fetch(`/api/sessions/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: cleanTitle }),
      })
      if (!res.ok) { get().addToast('Failed to rename session', 'error'); return }
      set((st) => ({
        sessions: st.sessions.map((s) => s.id === id ? { ...s, title: cleanTitle } : s),
        current: st.current?.id === id ? { ...st.current, title: cleanTitle } : st.current,
      }))
    } catch {
      get().addToast('Failed to rename session', 'error')
    }
  },

  async deleteSession(id) {
    try {
      const res = await fetch(`/api/sessions/${id}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) {
        get().addToast('Failed to delete session', 'error')
        await get().refreshList()
        return null
      }
    } catch {
      get().addToast('Failed to delete session', 'error')
      return null
    }
    const remaining = get().sessions.filter((s) => s.id !== id)
    set({ sessions: remaining })
    if (get().current?.id === id) {
      wsCleanups.forEach((fn) => fn())
      wsCleanups = []
      selectToken++
      set({
        current: null, events: [], pendingPrompt: null, status: 'idle',
        tree: {}, openFiles: [], activeFile: null, terminals: [], activePtyId: null,
        preview: { url: null, port: null, status: 'empty', unread: false, lastReason: null },
      })
      wsClient.disconnect()
    }
    return remaining[0]?.id ?? null
  },

  async clearChat(id) {
    try {
      const res = await fetch(`/api/sessions/${id}/clear`, { method: 'POST' })
      if (res.status === 409) {
        get().addToast('Stop the agent before clearing the chat.', 'error')
        return false
      }
      if (!res.ok) { get().addToast('Failed to clear the chat', 'error'); return false }
    } catch {
      get().addToast('Failed to clear the chat', 'error')
      return false
    }
    if (get().current?.id === id) set({ events: [], pendingPrompt: null })
    get().addToast('Chat cleared. Files and previews are kept.')
    return true
  },

  async setPermissionMode(mode) {
    const cur = get().current
    if (!cur) return
    const prev = cur.permissionMode
    set({ current: { ...cur, permissionMode: mode } })
    try {
      const res = await fetch(`/api/sessions/${cur.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permissionMode: mode }),
      })
      if (!res.ok) throw new Error(String(res.status))
    } catch {
      set((st) => ({ current: st.current?.id === cur.id ? { ...st.current, permissionMode: prev } : st.current }))
      get().addToast('Failed to change the permission mode', 'error')
    }
  },

  decidePermission(decision, pattern) {
    const { pendingPrompt } = get()
    if (!pendingPrompt) return
    wsClient.send({
      type: 'permission:decision',
      promptId: pendingPrompt.promptId,
      decision,
      ...(pattern !== undefined ? { pattern } : {}),
    })
    set({ pendingPrompt: null })
  },

  // ── PTY ──
  terminals: [],
  activePtyId: null,

  openTerminal(cwd) {
    const ptyId = randomUUID()
    const tab: PtyTab = { ptyId, title: `Terminal ${get().terminals.length + 1}`, exited: false }
    set((st) => ({ terminals: [...st.terminals, tab], activePtyId: ptyId }))
    // Send pty:open — cols/rows will be resized by the component via pty:resize
    wsClient.send({ type: 'pty:open', ptyId, cols: 80, rows: 24, ...(cwd !== undefined ? { cwd } : {}) })
  },

  closeTerminal(ptyId) {
    wsClient.send({ type: 'pty:close', ptyId })
    disposePty(ptyId)
    set((st) => {
      const terminals = st.terminals.filter((t) => t.ptyId !== ptyId)
      const activePtyId = st.activePtyId === ptyId
        ? (terminals[terminals.length - 1]?.ptyId ?? null)
        : st.activePtyId
      return { terminals, activePtyId }
    })
  },

  setActivePty(ptyId) {
    set({ activePtyId: ptyId })
  },

  removePty(ptyId) {
    set((st) => {
      const terminals = st.terminals.filter((t) => t.ptyId !== ptyId)
      const activePtyId = st.activePtyId === ptyId
        ? (terminals[terminals.length - 1]?.ptyId ?? null)
        : st.activePtyId
      return { terminals, activePtyId }
    })
  },

  // ── Files ──
  tree: {},
  openFiles: [],
  activeFile: null,

  async loadDir(path) {
    const { current } = get()
    if (!current) return
    try {
      const res = await fetch(`/api/sessions/${current.id}/files?path=${encodeURIComponent(path)}`)
      if (!res.ok) {
        // Don't stay stuck at "Loading…" — show empty so the user can retry
        set((st) => ({ tree: { ...st.tree, [path]: [] } }))
        return
      }
      const entries = await res.json() as DirEntry[]
      set((st) => ({ tree: { ...st.tree, [path]: entries } }))
    } catch {
      set((st) => ({ tree: { ...st.tree, [path]: [] } }))
    }
  },

  collapseDir(path) {
    set((st) => {
      const next = { ...st.tree }
      for (const key of Object.keys(next)) {
        if (key === path || key.startsWith(path + '/')) delete next[key]
      }
      return { tree: next }
    })
  },

  async openFile(path) {
    const { current, openFiles } = get()
    if (!current) return
    const existing = openFiles.find((f) => f.path === path)
    if (existing) { set({ activeFile: path }); return }
    try {
      const res = await fetch(`/api/sessions/${current.id}/files/content?path=${encodeURIComponent(path)}`)
      if (!res.ok) {
        get().addToast(`Failed to open ${path}`, 'error')
        return
      }
      const body = await res.json() as { content: string; sha: string; mtime: number }
      const file: OpenFile = { path, content: body.content, sha: body.sha, dirty: false, externallyModified: false }
      set((st) => ({ openFiles: [...st.openFiles, file], activeFile: path }))
    } catch { get().addToast(`Error reading ${path}`, 'error') }
  },

  closeFile(path) {
    set((st) => {
      const openFiles = st.openFiles.filter((f) => f.path !== path)
      const activeFile = st.activeFile === path
        ? (openFiles[openFiles.length - 1]?.path ?? null)
        : st.activeFile
      return { openFiles, activeFile }
    })
  },

  setActiveFile(path) {
    set({ activeFile: path })
  },

  updateContent(path, content) {
    set((st) => ({
      openFiles: st.openFiles.map((f) =>
        f.path === path ? { ...f, content, dirty: true } : f,
      ),
    }))
  },

  async saveFile(path, content) {
    const { current, openFiles } = get()
    if (!current) return
    const file = openFiles.find((f) => f.path === path)
    try {
      const res = await fetch(`/api/sessions/${current.id}/files/content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, content, baseSha: file?.sha }),
      })
      if (res.status === 409) {
        const body = await res.json() as { content: string; sha: string }
        get().addToast(`Conflict: ${path} was modified externally. Reload to see latest.`, 'error')
        set((st) => ({
          openFiles: st.openFiles.map((f) =>
            f.path === path ? { ...f, externallyModified: true } : f,
          ),
        }))
        void body
        return
      }
      if (!res.ok) { get().addToast(`Save failed: ${path}`, 'error'); return }
      const body = await res.json() as { sha: string }
      set((st) => ({
        openFiles: st.openFiles.map((f) =>
          f.path === path ? { ...f, content, sha: body.sha, dirty: false, externallyModified: false } : f,
        ),
      }))
    } catch { get().addToast(`Error saving ${path}`, 'error') }
  },

  onFileChanged(path) {
    set((st) => ({
      openFiles: st.openFiles.map((f) =>
        f.path === path && !f.dirty
          ? { ...f, externallyModified: true }
          : f,
      ),
    }))
  },

  async renameFile(from, to) {
    const { current } = get()
    if (!current) return
    try {
      const res = await fetch(`/api/sessions/${current.id}/files/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to }),
      })
      if (!res.ok) { get().addToast('Rename failed', 'error'); return }
      // Update open file if it was renamed
      set((st) => ({
        openFiles: st.openFiles.map((f) => f.path === from ? { ...f, path: to } : f),
        activeFile: st.activeFile === from ? to : st.activeFile,
        tree: {},  // invalidate whole tree
      }))
    } catch { get().addToast('Error renaming file', 'error') }
  },

  async removeFile(path) {
    const { current } = get()
    if (!current) return
    try {
      const res = await fetch(`/api/sessions/${current.id}/files`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      })
      if (!res.ok) { get().addToast('Delete failed', 'error'); return }
      set((st) => ({
        openFiles: st.openFiles.filter((f) => f.path !== path),
        activeFile: st.activeFile === path
          ? (st.openFiles.find((f) => f.path !== path)?.path ?? null)
          : st.activeFile,
        tree: {},  // invalidate tree
      }))
    } catch { get().addToast('Error deleting file', 'error') }
  },

  // ── Preview ──
  preview: { url: null, port: null, status: 'empty', unread: false, lastReason: null },
  centerTab: 'preview',

  setCenterTab(tab) {
    set((st) => ({
      centerTab: tab,
      // Clearing unread when the user views the Preview tab.
      preview: tab === 'preview' ? { ...st.preview, unread: false } : st.preview,
    }))
  },

  onPreviewAvailable(port, url) {
    if (!get().current?.id) return
    // The server builds the URL: each preview has its own origin
    // (<sid>-<port>.preview.localhost), served by Caddy → container:port.
    set((st) => ({
      preview: {
        url,
        port,
        status: 'loading',
        // Mark unread only if the user isn't already looking at the preview.
        unread: st.centerTab !== 'preview',
        lastReason: null,
      },
      // Show the preview when a server comes up — unless the user is typing
      // in a terminal.
      centerTab: st.centerTab === 'code' ? 'preview' : st.centerTab,
    }))
  },

  onPreviewUnavailable(_port, reason) {
    // restored/hibernated: the container was replaced, so the old URL is
    // dead (it would load a blank 502), not merely stopped.
    const gone = reason === 'restored' || reason === 'hibernated'
    set((st) => ({
      preview: {
        ...st.preview,
        status: gone ? 'empty' : 'crashed',
        lastReason: reason,
        url: gone ? null : st.preview.url,
      },
    }))
  },

  setPreviewStatus(status) {
    set((st) => ({ preview: { ...st.preview, status } }))
  },

  resetPreview() {
    set({ preview: { url: null, port: null, status: 'empty', unread: false, lastReason: null } })
  },
}))
