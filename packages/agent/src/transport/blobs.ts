// Blob upload over HTTPS (decision P5): content-addressed, idempotent PUTs. Blobs wait on disk until uploaded, so
// screenshots taken while control is unreachable are uploaded later (principle 6: evidence is never lost).
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AGENT_BLOB_PATH } from '@roverqa/shared';

export class BlobUploader {
  private readonly dir: string;
  private draining: Promise<void> | null = null;
  private again = false;
  uploaded = 0;
  /** Blobs control refused for good (too large, malformed): dropped so they don't block the rest. */
  refused = 0;
  lastError: string | null = null;

  constructor(
    bufferDir: string,
    private readonly controlUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.dir = path.join(bufferDir, 'blobs');
    mkdirSync(this.dir, { recursive: true });
  }

  /** Store a blob locally (idempotent) and start uploading in the background. */
  put(sha256: string, bytes: Buffer, mime = 'image/png'): void {
    const file = path.join(this.dir, `${sha256}.${mime === 'image/png' ? 'png' : 'bin'}`);
    if (!existsSync(file)) writeFileSync(file, bytes);
    void this.drain();
  }

  get pending(): number {
    return readdirSync(this.dir).length;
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
    });
  }

  private async drainOnce(): Promise<void> {
    for (const name of readdirSync(this.dir)) {
      const [sha, ext] = name.split('.');
      if (!sha || !/^[0-9a-f]{64}$/.test(sha)) continue;
      const file = path.join(this.dir, name);
      const url = this.controlUrl.replace(/\/$/, '') + AGENT_BLOB_PATH.replace('{sha256}', sha);
      try {
        const res = await this.fetchImpl(url, {
          method: 'PUT',
          headers: { authorization: `Bearer ${this.token}`, 'content-type': ext === 'png' ? 'image/png' : 'application/octet-stream' },
          body: readFileSync(file),
        });
        if (res.status === 400 || res.status === 413) {
          // Control will never take this blob (over its size limits, or malformed): drop it so it doesn't hold back
          // every blob after it. The step or observation keeps its reference; the picture is missing.
          const why = await res.text().catch(() => '');
          this.log(`control refused blob ${sha} (HTTP ${res.status}): ${why.slice(0, 300)}; dropped`);
          unlinkSync(file);
          this.refused++;
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        unlinkSync(file);
        this.uploaded++;
        this.lastError = null;
      } catch (e) {
        this.lastError = (e as Error).message;
        return; // control unreachable: keep the rest for the next drain (after reconnect)
      }
    }
  }
}
