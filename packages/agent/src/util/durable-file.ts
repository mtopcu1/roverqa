// Files that must survive a crash or a power cut: write a temp file, fsync it, rename it over the old one, fsync the
// directory. A crash at any point leaves the old file or the new one, never half of one.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** fsync a directory, so a rename in it is on disk. Some filesystems refuse; the rename is still atomic there. */
function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not supported here (some network and container filesystems).
  }
}

/** Replace `file` with `data`, durably. On an error (a full disk) the old file stays and no temp file is left. */
export function writeFileDurably(file: string, data: string | Uint8Array): void {
  const tmp = `${file}.tmp`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  syncDir(path.dirname(file));
}

/** The error code when `e` is a full disk or quota (the write can work again once space is freed), else null. */
export function diskFullCode(e: unknown): 'ENOSPC' | 'EDQUOT' | null {
  const code = e instanceof Error && 'code' in e ? e.code : null;
  return code === 'ENOSPC' || code === 'EDQUOT' ? code : null;
}
