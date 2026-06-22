import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  server: { port: 5180, strictPort: false, open: false },
  optimizeDeps: { exclude: ['@stickynote/core'] },
  build: {
    rollupOptions: {
      input: { main: r('./index.html'), sticky: r('./sticky.html') },
    },
  },
})
