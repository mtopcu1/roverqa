// Screenshot layout signatures computed on worker threads. Decoding a full-HD PNG takes tens of milliseconds; on the
// main thread that stalls every agent socket and HTTP request while it runs. Results are memoised by image hash (an
// unchanged page is often captured again), and identical requests in flight share one decode. When a worker cannot
// start (or dies), the pool logs once and computes inline, so signatures never go missing.
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { errorMessage } from '@roverqa/shared';
import { visualSignature } from './visual.js';

export interface VisualPoolOptions {
  /** Worker threads (default: half the CPUs minus one, 1 to 2). 0 decodes on the calling thread (tests). */
  threads?: number;
  /** Signatures memoised by image hash (default 512; each is 1.4 KB). */
  memo?: number;
  log?: (msg: string) => void;
}

interface Task {
  png: Buffer;
  resolve: (sig: Uint8Array | null) => void;
}

interface Slot {
  worker: Worker;
  tasks: Map<number, Task>;
}

export class VisualPool {
  private readonly threads: number;
  private readonly memoSize: number;
  private readonly memo = new Map<string, Uint8Array | null>();
  private readonly inflight = new Map<string, Promise<Uint8Array | null>>();
  private slots: Slot[] = [];
  private seq = 0;
  private inline = false;
  private closed = false;
  /** Images decoded (memo and in-flight hits not counted). */
  decoded = 0;

  constructor(private opts: VisualPoolOptions = {}) {
    this.threads = opts.threads === 0 ? 0 : Math.max(1, opts.threads ?? Math.min(2, Math.floor(availableParallelism() / 2) - 1));
    this.memoSize = opts.memo ?? 512;
  }

  /** The layout signature of the image with this hash (see `visualSignature`). */
  signature(sha256: string, png: Buffer): Promise<Uint8Array | null> {
    if (this.memo.has(sha256)) {
      const sig = this.memo.get(sha256)!;
      this.memo.delete(sha256);
      this.memo.set(sha256, sig);
      return Promise.resolve(sig);
    }
    const running = this.inflight.get(sha256);
    if (running) return running;
    const p = this.compute(png).then((sig) => {
      this.inflight.delete(sha256);
      this.memo.set(sha256, sig);
      if (this.memo.size > this.memoSize) this.memo.delete(this.memo.keys().next().value!);
      return sig;
    });
    this.inflight.set(sha256, p);
    return p;
  }

  /** Stop the workers; anything still queued is computed inline. */
  close(): void {
    this.closed = true;
    for (const s of this.slots) this.retire(s);
  }

  private compute(png: Buffer): Promise<Uint8Array | null> {
    this.decoded++;
    const slot = this.slot();
    if (!slot) return Promise.resolve(visualSignature(png));
    return new Promise((resolve) => {
      const id = ++this.seq;
      slot.tasks.set(id, { png, resolve });
      // A worker with work keeps the process alive; an idle one does not.
      slot.worker.ref();
      slot.worker.postMessage({ id, png });
    });
  }

  private slot(): Slot | null {
    if (this.inline || this.closed || this.threads === 0) return null;
    const idle = this.slots.find((s) => s.tasks.size === 0);
    if (idle) return idle;
    if (this.slots.length < this.threads) {
      try {
        const s = this.spawn();
        this.slots.push(s);
        return s;
      } catch (e) {
        this.fallBack(e);
        return null;
      }
    }
    return this.slots.reduce((a, b) => (b.tasks.size < a.tasks.size ? b : a));
  }

  private spawn(): Slot {
    // From source (tests, `pnpm start`) the worker is TypeScript too: load it through tsx like the main thread.
    const fromSource = import.meta.url.endsWith('.ts');
    const file = new URL(fromSource ? './visual-worker.ts' : './visual-worker.js', import.meta.url);
    const execArgv = fromSource
      ? [...process.execArgv, '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href]
      : process.execArgv;
    const worker = new Worker(file, { execArgv });
    worker.unref();
    const slot: Slot = { worker, tasks: new Map() };
    worker.on('message', (m: { id: number; sig: Uint8Array | null }) => {
      const t = slot.tasks.get(m.id);
      if (!t) return;
      slot.tasks.delete(m.id);
      if (slot.tasks.size === 0) worker.unref();
      t.resolve(m.sig ? new Uint8Array(m.sig) : null);
    });
    worker.on('error', (e) => this.fallBack(e, slot));
    worker.on('exit', (code) => {
      if (!this.closed) this.fallBack(new Error(`visual worker exited with code ${code}`), slot);
    });
    return slot;
  }

  /** Stop using workers: finish this slot's queued work inline and compute inline from now on. */
  private fallBack(e: unknown, slot?: Slot): void {
    if (!this.inline) this.opts.log?.(`visual signatures computed inline: ${errorMessage(e)}`);
    this.inline = true;
    if (slot) this.retire(slot);
  }

  private retire(slot: Slot): void {
    this.slots = this.slots.filter((s) => s !== slot);
    for (const t of slot.tasks.values()) t.resolve(visualSignature(t.png));
    slot.tasks.clear();
    void slot.worker.terminate();
  }
}
