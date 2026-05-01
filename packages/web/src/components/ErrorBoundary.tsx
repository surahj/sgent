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
        <div className="min-h-screen flex flex-col items-center justify-center bg-neutral-950 text-white gap-4">
          <p className="text-red-400 font-semibold">Something went wrong</p>
          <p className="text-neutral-500 text-sm max-w-sm text-center">{this.state.error.message}</p>
          <button
            onClick={() => window.location.reload()}
            className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-4 py-2 rounded"
          >
            Reload
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
