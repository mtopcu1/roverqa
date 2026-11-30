import { VisualPool } from '../../src/map/visual-pool.js';

let pool: VisualPool | undefined;

/**
 * One screenshot signature pool for every control and map engine a test file starts, decoding on the test's thread.
 * A pool each boots a worker thread (through tsx, about 300 ms) and decodes the same fixture screenshots again;
 * shared, each image is decoded once per file. Signatures depend only on the image bytes (the worker's are
 * byte-identical), so this changes no result as long as an image hash means the same bytes in every test (true for
 * blobs, which control stores by their real hash). `visual-offload.test.ts` covers the worker threads.
 */
export const sharedVisualPool = (): VisualPool => (pool ??= new VisualPool({ threads: 0 }));

/** A pool of its own that decodes on the test's thread: for tests that name images by made-up hashes. */
export const inlineVisualPool = (): VisualPool => new VisualPool({ threads: 0 });
