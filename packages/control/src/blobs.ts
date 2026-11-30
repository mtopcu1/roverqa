// Content-addressed blob store (decision D9/P5): files under <data_dir>/blobs/<aa>/<sha256>, indexed in `blobs`.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ImageRef, imageSize, imageWithinLimits, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from '@roverqa/shared';
import type { Db } from './db/migrate.js';
import { one, type RowOf } from './store/rows.js';
import type { Clock } from './util/clock.js';
import { badRequest, ControlError } from './util/errors.js';
import { sha256Hex } from './util/ids.js';
import { isDiskFull } from './util/periodic.js';

export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface BlobLimits {
  /** Total bytes of all stored blobs; 0 = no limit. */
  quotaBytes: number;
  /** Free space to keep on the blob directory's disk; 0 = don't check. */
  minFreeBytes: number;
}

const KB = 1024;
const MB = 1024 * KB;

/** Sizes for messages and Health: GB from 1 GB, KB under 1 MB, else whole MB. */
export const fmtBytes = (n: number) =>
  n >= 1024 * MB ? `${(n / 1024 / MB).toFixed(1)} GB` : n > 0 && n < MB ? `${(n / KB).toFixed(1)} KB` : `${Math.round(n / MB)} MB`;

/** What the Control health row shows about blob storage (BlobStore.room). */
export interface BlobRoom {
  usedBytes: number;
  quotaBytes: number;
  /** The last upload refused for room (507), until a later upload is stored. */
  refused: { at: string; message: string } | null;
}

export class BlobStore {
  private storedBytes: number;
  private refused: BlobRoom['refused'] = null;

  constructor(
    private db: Db,
    private dir: string,
    private clock: Clock,
    private limits: BlobLimits = { quotaBytes: 0, minFreeBytes: 0 },
  ) {
    this.storedBytes = one<{ n: number | null }>(db, 'SELECT SUM(bytes) AS n FROM blobs')?.n ?? 0;
  }

  /** Bytes of all stored blobs. */
  get totalBytes(): number {
    return this.storedBytes;
  }

  room(): BlobRoom {
    return { usedBytes: this.storedBytes, quotaBytes: this.limits.quotaBytes, refused: this.refused };
  }

  /** Refuse a new blob that would pass the quota or leave the disk with less than the free-space floor (507). */
  private checkRoom(bytes: number): void {
    const msg = this.noRoom(bytes);
    if (!msg) return;
    this.refused = { at: this.clock.now().toISOString(), message: msg };
    throw new ControlError('unavailable', msg, undefined, 507);
  }

  private noRoom(bytes: number): string | null {
    const { quotaBytes, minFreeBytes } = this.limits;
    if (quotaBytes > 0 && this.storedBytes + bytes > quotaBytes)
      return `blob storage is full: ${fmtBytes(this.storedBytes)} of ${fmtBytes(quotaBytes)} used. Raise ROVERQA_BLOB_QUOTA_GB or delete old data`;
    if (minFreeBytes <= 0) return null;
    mkdirSync(this.dir, { recursive: true });
    const fs = statfsSync(this.dir);
    const free = fs.bavail * fs.bsize;
    return free - bytes < minFreeBytes
      ? `disk almost full: ${fmtBytes(free)} free on the data volume, control keeps at least ${fmtBytes(minFreeBytes)} (ROVERQA_BLOB_MIN_FREE_GB)`
      : null;
  }

  /** A failed file write as an API error: a full disk is a 507 like the room checks (and shows on Health). */
  private writeFailed(e: unknown): ControlError {
    const code = e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : null;
    const message = e instanceof Error ? e.message : String(e);
    if (isDiskFull(code, message)) {
      const msg = `disk is full: could not store the blob (${code ?? message}). Free space on the data volume or move the data dir to a bigger disk`;
      this.refused = { at: this.clock.now().toISOString(), message: msg };
      return new ControlError('unavailable', msg, undefined, 507);
    }
    return new ControlError('internal', `could not store the blob (${code ?? message})`);
  }

  path(sha: string): string {
    return join(this.dir, sha.slice(0, 2), sha);
  }

  has(sha: string): boolean {
    return !!one(this.db, 'SELECT 1 FROM blobs WHERE sha256 = ?', sha) && existsSync(this.path(sha));
  }

  missing(shas: string[]): string[] {
    return [...new Set(shas)].filter((s) => !this.has(s));
  }

  meta(sha: string): { mime: string; bytes: number } | null {
    const r = one<Pick<RowOf<'blobs'>, 'mime' | 'bytes'>>(this.db, 'SELECT mime, bytes FROM blobs WHERE sha256 = ?', sha);
    return r && existsSync(this.path(sha)) ? { mime: r.mime, bytes: r.bytes } : null;
  }

  /** Store bytes under their hash. Idempotent; rejects a body whose hash doesn't match. */
  put(sha: string, data: Buffer, _mime?: string): { stored: boolean; image: ImageRef | null } {
    if (sha256Hex(data) !== sha) throw badRequest('body does not match the sha256 in the path');
    const dims = imageSize(data);
    if (dims && !imageWithinLimits(dims))
      throw badRequest(
        `image too large: ${dims.width} × ${dims.height} (at most ${MAX_IMAGE_SIDE} px a side and ${MAX_IMAGE_PIXELS / 1e6} MP)`,
      );
    // The type comes from the bytes, never from the uploader: a blob is served on the dashboard's origin, so an
    // agent-chosen text/html or image/svg+xml would be stored XSS against the admin.
    const kind = dims?.mime ?? 'application/octet-stream';
    const image: ImageRef | null =
      dims && IMAGE_MIMES.has(dims.mime)
        ? { sha256: sha, mime: dims.mime as ImageRef['mime'], width: dims.width, height: dims.height, masked: false }
        : null;
    if (this.has(sha)) return { stored: false, image };
    this.checkRoom(data.length);
    // A row whose file went missing is replaced: count only the difference.
    const prev = one<{ bytes: number }>(this.db, 'SELECT bytes FROM blobs WHERE sha256 = ?', sha)?.bytes ?? 0;
    const p = this.path(sha);
    mkdirSync(join(this.dir, sha.slice(0, 2)), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    try {
      writeSynced(tmp, data);
      renameSync(tmp, p);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw this.writeFailed(e);
    }
    this.db
      .prepare('INSERT OR REPLACE INTO blobs (sha256, mime, bytes, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sha, kind, data.length, dims?.width ?? null, dims?.height ?? null, this.clock.now().toISOString());
    this.storedBytes += data.length - prev;
    this.refused = null;
    return { stored: true, image };
  }
}

/** Write a file and flush it to disk, so a crash after the rename can't leave a named blob with missing bytes. */
function writeSynced(path: string, data: Buffer): void {
  const fd = openSync(path, 'w');
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
