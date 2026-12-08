import { useState, useEffect, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStore } from '../store/index.js'
import { Wordmark } from '../layout/Sidebar.js'

export function Login() {
  const { login } = useStore()
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [retryAfter, setRetryAfter] = useState(0)

  // Countdown for rate-limit
  useEffect(() => {
    if (retryAfter <= 0) return
    const t = setInterval(() => setRetryAfter((r) => Math.max(0, r - 1)), 1000)
    return () => clearInterval(t)
  }, [retryAfter])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (pending || retryAfter > 0) return
    setPending(true)
    setError('')
    const result = await login(password)
    setPending(false)
    if (result.ok) {
      navigate('/')
    } else {
      setError(result.error ?? 'Login failed')
      if (result.retryAfter) setRetryAfter(result.retryAfter)
    }
  }

  return (
    <div className="min-h-screen grid place-items-center bg-ink-950 grain px-6">
      <form onSubmit={handleSubmit} className="w-full max-w-[360px] animate-rise">
        <Wordmark size="lg" />
        <h1 className="mt-6 font-display text-[36px] leading-[1.05] tracking-[-0.01em] text-fg">Welcome back.</h1>
        <p className="mt-2 text-[14px] text-fg-muted">Enter this Sgent server’s password to continue.</p>

        <label className="block mt-8">
          <span className="sr-only">Password</span>
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
            autoComplete="current-password"
            className="w-full h-11 rounded-xl bg-ink-850 border border-white/[0.09] px-4 text-[14px] text-fg outline-none placeholder:text-fg-faint focus:border-signal/50 focus:shadow-[0_0_0_4px_rgb(200_245_96/0.07)] transition-all"
          />
        </label>

        {error && <p className="mt-3 text-[13px] text-danger" role="alert">{error}</p>}
        {retryAfter > 0 && (
          <p className="mt-3 text-[13px] text-warn" role="alert">Too many attempts. Try again in {retryAfter}s.</p>
        )}

        <button
          type="submit"
          disabled={pending || retryAfter > 0 || !password}
          className="mt-4 w-full h-11 rounded-xl bg-signal text-signal-ink text-[14px] font-semibold hover:bg-signal-strong disabled:bg-ink-700 disabled:text-fg-faint transition-colors"
        >
          {pending ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}
