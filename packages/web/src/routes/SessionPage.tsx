import { useEffect } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useStore } from '../store/index.js'
import { Shell } from '../layout/Shell.js'

export function SessionPage() {
  const { id } = useParams<{ id: string }>()
  const { selectSession, current } = useStore()
  const navigate = useNavigate()

  useEffect(() => {
    if (id && id !== current?.id) {
      void selectSession(id).then((found) => { if (!found) navigate('/', { replace: true }) })
    }
  }, [id, current?.id, selectSession, navigate])

  return <Shell sessionId={id ?? null} />
}
