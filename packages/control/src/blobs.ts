// Content-addressed blob store (decision D9/P5): files under <data_dir>/blobs/<aa>/<sha256>, indexed in `blobs`.
import { existsSync, mkdirSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ImageRef } from '@roverqa/shared';
import type { Db } from './db/migrate.js';
import { one, type RowOf } from './store/rows.js';
import type { Clock } from './util/clock.js';
import { badRequest, ControlError } from './util/errors.js';
import { sha256Hex } from './util/ids.js';

export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Largest image control stores or decodes. A screenshot is a viewport (1920 × 1080 at scale 2 is 8.3 MP); a decoded
 * image costs width × height × 4 bytes, so a tiny compressed file with a huge header would otherwise take gigabytes.
 */
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 40_000_000;

export function imageWithinLimits(d: { width: number; height: number }): boolean {
  return d.width <= MAX_IMAGE_SIDE && d.height <= MAX_IMAGE_SIDE && d.width * d.height <= MAX_IMAGE_PIXELS;
}

/** Header dimensions of a PNG or JPEG that is safe to decode; false when the header is missing or over the limits. */
export function safeToDecode(b: Uint8Array): boolean {
  const d = imageSize(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  return !!d && d.mime !== 'image/webp' && imageWithinLimits(d);
}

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
    writeFileSync(tmp, data);
    renameSync(tmp, p);
    this.db
      .prepare('INSERT OR REPLACE INTO blobs (sha256, mime, bytes, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sha, kind, data.length, dims?.width ?? null, dims?.height ?? null, this.clock.now().toISOString());
    this.storedBytes += data.length - prev;
    this.refused = null;
    return { stored: true, image };
  }
}

/** Width/height from PNG, JPEG or WebP headers; null for anything else. */
export function imageSize(b: Buffer): { mime: string; width: number; height: number } | null {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR')
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}
