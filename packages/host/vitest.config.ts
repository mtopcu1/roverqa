import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['@roverqa/source'] },
  ssr: { resolve: { conditions: ['@roverqa/source'] } },
  test: { include: ['test/**/*.test.ts'] },
});
