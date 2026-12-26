import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'

const backendTarget = process.env.KRIKBUZZ_DEV_PROXY_TARGET ?? 'http://127.0.0.1:3000'

function checkOrigin(name, value, schemes) {
  if (!value) return
  const url = URL.parse(value)
  if (!url || !schemes.includes(url.protocol) || url.origin !== value.replace(/\/$/, '') || url.hostname.includes('*')) {
    throw new Error(name + ' must be a secure public origin without a path, credentials or query')
  }
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') {
    const env = loadEnv(mode, process.cwd(), 'VITE_')
    checkOrigin('VITE_API_BASE_URL', env.VITE_API_BASE_URL, ['https:'])
    checkOrigin('VITE_WS_BASE_URL', env.VITE_WS_BASE_URL, ['wss:', 'https:'])
  }
  return {
    plugins: [react(), tailwindcss()],
    server: {
      proxy: {
        '/api': { target: backendTarget, changeOrigin: true },
        '/ws': { target: backendTarget, changeOrigin: true, ws: true },
      },
    },
  }
})
