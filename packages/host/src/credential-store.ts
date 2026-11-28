// The host credential on disk (<state dir>/credential.json, 0600): its shape, atomic writes, and the one rule for a
// file that is missing or unreadable. Nothing else reads or writes the file.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '@roverqa/shared';
import { z } from 'zod';

export const StoredCredential = z.object({
  host_id: z.string().min(1),
  host_name: z.string(),
  credential: z.string().min(1),
  /** The control URL the credential was issued by: another URL means another control, so join again. */
  control_url: z.string(),
});
export type StoredCredential = z.infer<typeof StoredCredential>;

export type CredentialRead =
  | { state: 'ok'; credential: StoredCredential }
  | { state: 'absent' }
  /** The file exists but can't be used (cut short by a kill mid-write, edited by hand, an unknown format). */
  | { state: 'corrupt'; error: string };

export interface CredentialIo {
  /** Write all of `data` to the open file (replaceable in tests to simulate a write cut short). */
  writeAll(fd: number, data: Buffer): void;
}

const defaultIo: CredentialIo = {
  writeAll(fd, data) {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off);
  },
};

export class CredentialStore {
  readonly file: string;

  constructor(
    readonly dir: string,
    private io: CredentialIo = defaultIo,
  ) {
    this.file = join(dir, 'credential.json');
  }

  read(): CredentialRead {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
      return { state: 'corrupt', error: errorMessage(e) };
    }
    try {
      const parsed = StoredCredential.safeParse(JSON.parse(raw));
      if (parsed.success) return { state: 'ok', credential: parsed.data };
      return {
        state: 'corrupt',
        error: `not a host credential: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}`,
      };
    } catch (e) {
      return { state: 'corrupt', error: `not a host credential: ${errorMessage(e)}` };
    }
  }

  /** Atomic: a temp file in the same directory, fsync, rename. A kill at any point leaves the old file or the new one. */
  write(c: StoredCredential): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      this.io.writeAll(fd, Buffer.from(JSON.stringify(StoredCredential.parse(c))));
      fsyncSync(fd);
    } catch (e) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw e;
    }
    closeSync(fd);
    renameSync(tmp, this.file);
    try {
      const d = openSync(this.dir, 'r');
      fsyncSync(d);
      closeSync(d);
    } catch {
      // Some filesystems don't fsync directories; the rename is still atomic.
    }
  }

  /** Move an unusable file out of the way (kept for a look): afterwards the credential is absent. Returns its new path. */
  setAside(): string {
    const to = `${this.file}.unreadable-${Date.now()}`;
    renameSync(this.file, to);
    return to;
  }

  forget(): void {
    rmSync(this.file, { force: true });
  }
}
