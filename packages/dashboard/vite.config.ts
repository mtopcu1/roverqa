import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  // Resolve @roverqa/shared to its TypeScript source, so no prior build of shared is needed.
  resolve: { conditions: ['@roverqa/source'] },
  ssr: { resolve: { conditions: ['@roverqa/source'] } },
  // In dev, /api is served by control (default port 8640).
  server: { proxy: { '/api': 'http://localhost:8640' } },
  test: { include: ['test/**/*.test.ts'] },
});
