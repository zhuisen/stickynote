import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  clearScreen: false,
  server: { port: 5181, strictPort: true },
  optimizeDeps: { exclude: ['@stickynote/core'] },
  build: {
    target: 'es2022',
    emptyOutDir: true,
    rollupOptions: {
      input: { main: r('./index.html'), sticky: r('./sticky.html'), popover: r('./popover.html') },
    },
  },
})
