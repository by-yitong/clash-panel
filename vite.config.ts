import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  root: 'web',
  build: {
    outDir: '../server/dist', emptyOutDir: true,
    rollupOptions: {
      output: {
        /* vendor chunks cache across deploys; app code stays small */
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) return 'react'
          if (id.includes('node_modules/@radix-ui')) return 'radix'
          return undefined
        },
      },
    },
  },
  server: { proxy: { '/api': 'http://localhost:3002', '/provider': 'http://localhost:3002' } },
})
