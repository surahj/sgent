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
  const previews = `localhost:${env['CADDY_HTTP_PORT'] || '8080'}`

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: Number(env['WEB_PORT'] || 5173),
      // Fail rather than silently move to the next port: `make dev`'s health
      // check would otherwise pass against whatever already holds WEB_PORT.
      strictPort: true,
      proxy: {
        '/api': `http://${api}`,
        '/ws': { target: `ws://${api}`, ws: true },
        // Legacy path-based preview URLs route through the Sgent-managed
        // Caddy (CADDY_HTTP_PORT, default 8080).
        '/preview': { target: `http://${previews}`, ws: true, changeOrigin: false },
      },
    },
  }
})
