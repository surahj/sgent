import { useState, useEffect, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStore } from '../store/index.js'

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
    <div className="min-h-screen flex items-center justify-center bg-neutral-950">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm bg-neutral-900 rounded-xl p-8 flex flex-col gap-5 border border-neutral-800"
      >
        <h1 className="text-blue-400 font-semibold text-xl">sgent</h1>
        <p className="text-neutral-400 text-sm">Enter the server password to continue.</p>

        <input
          type="password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
          className="bg-neutral-800 text-white text-sm rounded px-3 py-2 border border-neutral-700 focus:outline-none focus:border-blue-500 placeholder:text-neutral-600"
        />

        {error && <p className="text-red-400 text-sm">{error}</p>}
        {retryAfter > 0 && (
          <p className="text-yellow-400 text-sm">Too many attempts. Retry in {retryAfter}s.</p>
        )}

        <button
          type="submit"
          disabled={pending || retryAfter > 0}
          className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium text-sm py-2 rounded"
        >
          {pending ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  )
}
