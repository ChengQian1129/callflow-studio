import React from 'react'
import ReactDOM from 'react-dom/client'
import { MotionConfig } from 'motion/react'
import { Toaster } from 'sonner'
import App from './App.tsx'
import './index.css'
import { AuthProvider } from './contexts/AuthContext'
import { ErrorBoundary } from './components/ErrorBoundary'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <MotionConfig reducedMotion="user">
      <ErrorBoundary>
        <AuthProvider>
          <App />
          <Toaster position="bottom-right" richColors closeButton duration={3000} />
        </AuthProvider>
      </ErrorBoundary>
    </MotionConfig>
  </React.StrictMode>,
)
