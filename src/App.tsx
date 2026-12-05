import { lazy, Suspense, useEffect, useState } from 'react'
import { ConfirmProvider } from './contexts/ConfirmContext'
import { useAuth } from './contexts/useAuth'
import { clearSourceStorage } from './utils/contentSession'
import { desktopEnvironment } from './utils/desktopEnvironment'
const WorkspaceLayout = lazy(() => import('./components/Layout'))
const CapturePreviewLink = lazy(() => import('./components/CapturePreviewLink'))

const capturePreviewReference = () => new URLSearchParams(window.location.hash.slice(1)).get('capturePreview')

function ContentWorkspace() {
  const { token, user } = useAuth()
  const [access, setAccess] = useState<{ token: string | null; allowed: boolean; operationDetails: boolean } | null>(null)
  useEffect(() => {
    if (!token) {
      clearSourceStorage()
      setAccess({ token: null, allowed: false, operationDetails: false })
      return
    }
    const controller = new AbortController()
    let sequence = 0
    const check = async () => {
      const request = ++sequence
      try {
        const response = await fetch('/api/content/access', {
          headers: token ? { Authorization: 'Bearer ' + token } : {},
          cache: 'no-store', signal: controller.signal,
        })
        const body = response.ok ? await response.json() : null
        if (!controller.signal.aborted && request === sequence) {
          const allowed = body?.source_read === true
          const operationDetails = allowed && body?.operation_details === true
          if (!allowed) clearSourceStorage()
          setAccess({ token, allowed, operationDetails })
        }
      } catch {
        if (!controller.signal.aborted && request === sequence) {
          clearSourceStorage()
          setAccess({ token, allowed: false, operationDetails: false })
        }
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), 15000)
    const refresh = () => void check()
    window.addEventListener('focus', refresh)
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [token])
  const allowed = !!token && access?.token === token && access.allowed
  const operationDetailRead = !!token && access?.token === token && access.operationDetails
  return <Suspense fallback={<p className="p-4 text-sm">Loading workspace…</p>}>
    <WorkspaceLayout sourceRead={allowed} operationDetailRead={operationDetailRead}
      key={String(user?.id ?? 'anonymous')} />
  </Suspense>
}

function App() {
  const { token } = useAuth()
  const [reference, setReference] = useState(capturePreviewReference)
  useEffect(() => {
    const update = () => setReference(capturePreviewReference())
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  if (!token && desktopEnvironment()?.singleUser) {
    return <p role="alert" className="p-4 text-sm">Close and reopen Callflow Studio to continue.</p>
  }
  return (
    <ConfirmProvider>
      {reference === null ? <ContentWorkspace /> : <Suspense fallback={<p className="p-4 text-sm">Loading Preview…</p>}>
        <CapturePreviewLink reference={reference} />
      </Suspense>}
    </ConfirmProvider>
  )
}

export default App
