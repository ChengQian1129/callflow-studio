import { configDefaults, defineConfig } from 'vitest/config'
import { loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import net from 'node:net'

const isPortOpen = (port: number, host = '127.0.0.1', timeoutMs = 200): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (result: boolean) => {
      socket.removeAllListeners()
      try {
        socket.destroy()
      } catch {
        // ignore
      }
      resolve(result)
    }
    socket.setTimeout(timeoutMs)
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
    socket.connect(port, host, () => done(true))
  })

// https://vitejs.dev/config/
export default defineConfig(async ({ command, mode }) => {
  const localEnv = command === 'serve'
    ? loadEnv(mode, process.cwd(), ['VITE_BACKEND_PROXY_TARGET', 'BACKEND_PROXY_TARGET', 'VITE_LAB_BACKEND_PROXY_TARGET', 'LAB_BACKEND_PROXY_TARGET'])
    : {}
  const envOverride = process.env.VITE_BACKEND_PROXY_TARGET || process.env.BACKEND_PROXY_TARGET
    || localEnv.VITE_BACKEND_PROXY_TARGET || localEnv.BACKEND_PROXY_TARGET
  const labEnvOverride = process.env.VITE_LAB_BACKEND_PROXY_TARGET || process.env.LAB_BACKEND_PROXY_TARGET
    || localEnv.VITE_LAB_BACKEND_PROXY_TARGET || localEnv.LAB_BACKEND_PROXY_TARGET
  let backendTarget = envOverride || 'http://localhost:5000'
  let labBackendTarget = labEnvOverride || 'http://127.0.0.1:5001'

  if (!envOverride && command === 'serve') {
    const has5000 = await isPortOpen(5000)
    const has5001 = await isPortOpen(5001)
    if (!has5000 && has5001) {
      backendTarget = 'http://127.0.0.1:5001'
    }
  }

  return {
    plugins: [react()],
    test: {
      exclude: [
        ...configDefaults.exclude,
        '.venv/**', 'lab-data/**', 'outputs/**', 'tmp/**',
        'scripts/*.test.mjs', // These suites use node:test and run in npm's pretest step.
      ],
    },
    resolve: { dedupe: ['react', 'react-dom'] },
    optimizeDeps: { include: ['@tanstack/react-virtual'] },
    build: {
      minify: 'terser',
      terserOptions: {
        // Keep local production validation within the same memory budget as
        // the capture readers instead of spawning one minifier per CPU.
        maxWorkers: 1,
        compress: {
          drop_console: true,
          drop_debugger: true,
        },
      },
      rollupOptions: {
        input: { main: 'index.html', specViewer: 'spec_viewer.html' },
        output: {
          onlyExplicitManualChunks: true,
          entryFileNames: 'assets/[name]-[hash].js',
          // Only the source-derived AAT reader is protected. The ordinary
          // workbench, protocol library and spec viewer must remain loadable
          // for anonymous and ordinary users.
          chunkFileNames: chunk => chunk.name === 'protected-source'
            ? 'protected/[name]-[hash].js' : 'assets/[name]-[hash].js',
          manualChunks(id) {
            if (id.includes('/src/components/SourceExploreWorkspace.')
              || id.includes('/src/components/AatCasePreview.')
              || id.includes('/src/utils/vonrDemo.')) {
              return 'protected-source'
            }
            if (id.includes('/node_modules/react') || id.includes('/node_modules/react-dom')) return 'vendor-react'
            if (id.includes('/node_modules/motion/')) return 'vendor-motion'
            return undefined
          },
        },
      },
    },
    server: {
      host: '127.0.0.1',
      watch: {
        // Decoder/capture and native simulator build artifacts are not frontend
        // source. Some contain filesystem entries Windows cannot enumerate.
        // Watching them can terminate Vite before a Case is even opened.
        ignored: [
          '**/node_modules/**',
          '**/.git/**',
          '**/lab-data/captures/**',
          '**/lab-data/aat-builds/**',
          '**/outputs/**',
          '**/tmp/**',
        ],
      },
      proxy: {
        // The simulator owns /api/lab while the main application owns the
        // dossier, procedure, and message-library endpoints under /api.
        '/api/lab': {
          target: labBackendTarget,
          changeOrigin: true,
        },
        '/api': {
          target: backendTarget,
          changeOrigin: true,
        },
      },
    },
  }
})
