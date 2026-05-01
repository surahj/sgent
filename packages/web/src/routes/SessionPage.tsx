import { useEffect } from 'react'
import { useParams } from 'react-router-dom'
import { useStore } from '../store/index.js'
import { Shell } from '../layout/Shell.js'

export function SessionPage() {
  const { id } = useParams<{ id: string }>()
  const { selectSession, current } = useStore()

  useEffect(() => {
    if (id && id !== current?.id) {
      void selectSession(id)
    }
  }, [id, current?.id, selectSession])

  return <Shell />
}
