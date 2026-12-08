import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { useEffect } from 'react'
import { useStore } from './store/index.js'
import { Login } from './routes/Login.js'
import { SessionPage } from './routes/SessionPage.js'
import { Shell } from './layout/Shell.js'

function AuthGuard({ children }: { children: React.ReactNode }) {
  const authenticated = useStore((s) => s.authenticated)
  if (authenticated === null) {
    return (
      <div className="min-h-screen grid place-items-center bg-ink-950" role="status" aria-label="Loading">
        <span className="size-5 rounded-full border-2 border-signal/80 border-t-transparent animate-spin" />
      </div>
    )
  }
  if (!authenticated) return <Navigate to="/login" replace />
  return <>{children}</>
}

export function AppRouter() {
  const { bootstrap, refreshList } = useStore()

  useEffect(() => {
    void bootstrap().then(() => {
      const { authenticated } = useStore.getState()
      if (authenticated) void refreshList()
    })
  }, [bootstrap, refreshList])

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          path="/"
          element={
            <AuthGuard>
              <Shell />
            </AuthGuard>
          }
        />
        <Route
          path="/sessions/:id"
          element={
            <AuthGuard>
              <SessionPage />
            </AuthGuard>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
