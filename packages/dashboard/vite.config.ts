import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// `--mode fixtures` serves the synthetic sample dataset instead of control (same as VITE_DATA=fixtures).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // Resolve @roverqa/shared to its TypeScript source, so no prior build of shared is needed.
  resolve: {
    conditions: ['@roverqa/source'],
    alias: { '@geist-fonts': fileURLToPath(new URL('./node_modules/geist/dist/fonts', import.meta.url)) },
  },
  ssr: { resolve: { conditions: ['@roverqa/source'] } },
  define: mode === 'fixtures' ? { 'import.meta.env.VITE_DATA': JSON.stringify('fixtures') } : {},
  build: { target: 'es2023', chunkSizeWarningLimit: 2000, outDir: mode === 'fixtures' ? 'dist-fixtures' : 'dist' },
  // In dev, /api is served by control (default port 8640).
  server: { proxy: { '/api': 'http://localhost:8640' } },
  preview: { port: 4179, strictPort: true },
  test: { include: ['test/**/*.test.ts', 'test/**/*.test.tsx'], env: { TZ: 'UTC' } },
}));
