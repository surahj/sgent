import { ErrorBoundary } from './components/ErrorBoundary.js'
import { Toasts } from './components/Toasts.js'
import { AppRouter } from './router.js'

export function App() {
  return (
    <ErrorBoundary>
      <AppRouter />
      <Toasts />
    </ErrorBoundary>
  )
}
