// Worker thread of `VisualPool`: decodes a screenshot and computes its layout signature off control's main thread.
import { parentPort } from 'node:worker_threads';
import { visualSignature } from './visual.js';

parentPort!.on('message', (m: { id: number; png: Uint8Array }) => {
  let sig: Uint8Array | null = null;
  try {
    sig = visualSignature(Buffer.from(m.png.buffer, m.png.byteOffset, m.png.byteLength));
  } catch {
    sig = null;
  }
  parentPort!.postMessage({ id: m.id, sig });
});
