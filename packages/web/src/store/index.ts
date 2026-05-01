import { create } from 'zustand'
import type { SessionDto, AgentEvent, PermissionPromptDto, PermissionDecision } from '../lib/types.js'
import { wsClient, agentEventFromWire, promptFromWire } from '../lib/ws.js'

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
  events: AgentEvent[]
  pendingPrompt: PermissionPromptDto | null
  status: 'idle' | 'streaming' | 'error'
  refreshList: () => Promise<void>
  selectSession: (id: string) => Promise<void>
  newSession: (title?: string) => Promise<string>
  sendMessage: (content: string) => Promise<void>
  abort: () => void
  decidePermission: (decision: PermissionDecision, pattern?: string) => void
}

// ── Combined store ────────────────────────────────────────────────────────────

type Store = ToastSlice & AuthSlice & SessionSlice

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
  events: [],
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
    const res = await fetch(`/api/sessions/${id}`)
    if (!res.ok) { get().addToast('Session not found', 'error'); return }
    const s = await res.json() as SessionDto
    set({ current: s, events: [], pendingPrompt: null, status: 'idle' })

    wsClient.disconnect()
    wsClient.connect(id)

    wsClient.on('agent', (ev) => {
      const event = agentEventFromWire(ev)
      set((st) => ({ events: [...st.events, event] }))
      if (event.type === 'turn:end') set({ status: 'idle' })
      if (event.type === 'error') set({ status: 'error' })
    })
    wsClient.on('permission:prompt', (ev) => {
      set({ pendingPrompt: promptFromWire(ev) })
    })
    wsClient.on('error', (ev) => {
      if (!ev.recoverable) get().addToast(ev.message, 'error')
    })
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
    set({ status: 'streaming' })
    wsClient.send({ type: 'user:message', content })
  },

  abort() {
    wsClient.send({ type: 'agent:abort' })
    set({ status: 'idle' })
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
}))
