// Blob upload over HTTPS (decision P5): content-addressed, idempotent PUTs. Blobs wait on disk until uploaded, so
// screenshots taken while control is unreachable are uploaded later (principle 6: evidence is never lost).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_BLOB_PATH, errorMessage } from '@roverqa/shared';

const EXT_BY_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const MIME_BY_EXT: Record<string, string> = Object.fromEntries(Object.entries(EXT_BY_MIME).map(([m, e]) => [e, m]));
const BLOB_NAME = /^([0-9a-f]{64})\.(\w+)$/;

/**
 * A 4xx that retrying can't fix (malformed, too large, wrong type). 401/403 (token), 408 (timeout) and 429 (busy)
 * can pass, so those blobs stay for a later pass.
 */
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface BlobUploaderOptions {
  /** One PUT may take this long before it is abandoned and retried on a later pass (default 60 s). */
  uploadTimeoutMs?: number;
  /** After a pass that left blobs behind, try again this much later (default 30 s; 0 = only on the next put). */
  retryMs?: number;
}

const refusedForGood = (status: number): boolean => status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);

export class BlobUploader {
  private readonly dir: string;
  /** Blobs control refused for good, kept for inspection; nothing uploads them again. */
  private readonly rejectedDir: string;
  private draining: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private again = false;
  uploaded = 0;
  /** Blobs control refused for good (too large, malformed): set aside so they don't block the rest. */
  refused = 0;
  /** What kept the last pass from uploading everything; null when it did. */
  lastError: string | null = null;

  constructor(
    bufferDir: string,
    private readonly controlUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly log: (message: string) => void = () => {},
    private readonly opts: BlobUploaderOptions = {},
  ) {
    this.dir = path.join(bufferDir, 'blobs');
    this.rejectedDir = path.join(bufferDir, 'blobs-rejected');
    mkdirSync(this.dir, { recursive: true });
  }

  /** Store a blob locally (idempotent) and start uploading in the background. */
  put(sha256: string, bytes: Buffer, mime = 'image/png'): void {
    this.store(sha256, bytes, mime);
    void this.drain();
  }

  /**
   * Write a blob to the queue without starting a pass. The write goes to a temporary name first, so a crash never
   * leaves a torn file under the blob's name; a file already there is kept only if its bytes still match the hash.
   */
  store(sha: string, bytes: Buffer, mime = 'image/png'): void {
    const file = path.join(this.dir, `${sha}.${EXT_BY_MIME[mime] ?? 'bin'}`);
    if (existsSync(file) && sha256(readFileSync(file)) === sha) return;
    const tmp = path.join(this.dir, `.${sha}.${process.pid}.tmp`);
    writeFileSync(tmp, bytes);
    renameSync(tmp, file);
  }

  /** Drain, but give up waiting after `ms` (the pass goes on in the background). True when the queue was drained. */
  async drainWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), ms);
    });
    try {
      return await Promise.race([this.drain().then(() => true as const), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  get pending(): number {
    return readdirSync(this.dir).filter((n) => BLOB_NAME.test(n)).length;
  }

  /** Upload every waiting blob. A call during a pass schedules one more pass, so new blobs are never missed. */
  drain(): Promise<void> {
    if (this.draining) {
      this.again = true;
      return this.draining;
    }
    const pass = this.drainOnce().finally(() => {
      this.draining = null;
    });
    this.draining = pass;
    return pass.then(() => {
      if (this.again && !this.lastError) {
        this.again = false;
        return this.drain();
      }
      this.again = false;
      if (this.lastError) this.scheduleRetry();
    });
  }

  private async drainOnce(): Promise<void> {
    this.lastError = null;
    for (const name of readdirSync(this.dir)) {
      const m = BLOB_NAME.exec(name);
      if (!m) continue;
      const [, sha, ext] = m as unknown as [string, string, string];
      const file = path.join(this.dir, name);
      const url = this.controlUrl.replace(/\/$/, '') + AGENT_BLOB_PATH.replace('{sha256}', sha);
      const body = readFileSync(file);
      if (sha256(body) !== sha) {
        // Torn on disk (a crash before atomic writes, a bad disk): control would refuse it anyway.
        this.log(`blob ${sha} on disk doesn't match its hash; moved to ${this.rejectedDir}`);
        this.setAside(file, name);
        continue;
      }
      const timeoutMs = this.opts.uploadTimeoutMs ?? 60_000;
      try {
        const res = await this.fetchImpl(url, {
          method: 'PUT',
          headers: { authorization: `Bearer ${this.token}`, 'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (refusedForGood(res.status)) {
          // Control will never take this blob (over its size limits, malformed, wrong type): set it aside so it doesn't
          // hold back every blob after it. The step or observation keeps its reference; the picture is missing.
          const why = await res.text().catch(() => '');
          this.log(`control refused blob ${sha} (HTTP ${res.status}): ${why.slice(0, 300)}; moved to ${this.rejectedDir}`);
          this.setAside(file, name);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        unlinkSync(file);
        this.uploaded++;
      } catch (e) {
        if ((e as Error).name === 'TimeoutError') {
          // Control (or the path to it) is stuck on this one: keep it for a later pass and try the next blob.
          this.lastError = `upload of blob ${sha} timed out after ${Math.round(timeoutMs / 1000)} s`;
          continue;
        }
        this.lastError = errorMessage(e);
        return; // control unreachable: keep the rest for the next drain (after reconnect)
      }
    }
  }

  private setAside(file: string, name: string): void {
    mkdirSync(this.rejectedDir, { recursive: true });
    renameSync(file, path.join(this.rejectedDir, name));
    this.refused++;
  }

  private scheduleRetry(): void {
    const ms = this.opts.retryMs ?? 30_000;
    if (ms <= 0 || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.drain();
    }, ms);
    this.retryTimer.unref();
  }
}
