/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

// The backend serves the built app at /app/ (src/ops/web-static.ts); the router basename follows BASE_URL (see routes.tsx).
export default defineConfig({
  base: '/app/',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  // Dev proxy to a local backend (port 18080, never 8080) when VITE_API_MODE=real and VITE_API_BASE is unset.
  server: { proxy: { '/api/v1': { target: 'http://127.0.0.1:18080', changeOrigin: false } } },
  build: {
    sourcemap: false,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
  },
});
