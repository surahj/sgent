import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

export default defineConfig(({ mode }) => {
  // Resolve the backend's PORT exactly as the backend does (repo-root .env,
  // with the process environment taking precedence) — a hardcoded target
  // leaves the proxy pointing at the wrong server whenever PORT is overridden.
  const env = loadEnv(mode, REPO_ROOT, '')
  const api = `localhost:${env['PORT'] || '8787'}`

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      proxy: {
        '/api': `http://${api}`,
        '/ws': { target: `ws://${api}`, ws: true },
        // Preview URLs route through the Sgent-managed Caddy on :8080.
        // Same-origin via this proxy avoids mixed-content and CORS in dev.
        '/preview': { target: 'http://localhost:8080', ws: true, changeOrigin: false },
      },
    },
  }
})
