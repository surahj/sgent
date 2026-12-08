import { Component, type ReactNode } from 'react'

interface Props { children: ReactNode }
interface State { error: Error | null }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen grid place-items-center bg-ink-950 grain px-6 text-center">
          <div className="max-w-sm">
            <p className="font-display text-[30px] leading-tight text-fg">Something broke.</p>
            <p className="mt-2 text-[13px] text-fg-subtle break-words">{this.state.error.message}</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-6 h-9 px-4 rounded-lg bg-signal text-signal-ink text-[13px] font-semibold hover:bg-signal-strong"
            >
              Reload
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
