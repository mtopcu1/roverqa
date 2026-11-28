import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['@roverqa/source'] },
  ssr: { resolve: { conditions: ['@roverqa/source'] } },
  // Map tests replay the whole fixture run through the matcher; under parallel load they need more than 5 s.
  test: { include: ['test/**/*.test.ts'], setupFiles: ['test/helpers/setup.ts'], testTimeout: 30_000 },
});
