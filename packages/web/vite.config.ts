import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8787',
      '/ws': { target: 'ws://localhost:8787', ws: true },
      // Preview URLs route through the Sgent-managed Caddy on :8080.
      // Same-origin via this proxy avoids mixed-content and CORS in dev.
      '/preview': { target: 'http://localhost:8080', ws: true, changeOrigin: false },
    },
  },
})
