// A minimal tar writer (ustar): enough to hand a warm container its launch file with `PUT /containers/{id}/archive`.
// Docker unpacks it as root with the owner and mode each entry names.

export interface TarEntry {
  /** Path inside the archive, relative (`dir/` for a directory). At most 100 bytes. */
  name: string;
  mode: number;
  uid: number;
  gid: number;
  /** File contents; none for a directory. */
  body?: Buffer;
}

const BLOCK = 512;

function field(h: Buffer, at: number, len: number, value: string): void {
  h.write(value, at, len, 'ascii');
}

/** An octal number in `len` bytes, zero-padded, ending in NUL. */
function octal(h: Buffer, at: number, len: number, n: number): void {
  field(h, at, len, `${n.toString(8).padStart(len - 1, '0')}\0`);
}

function header(e: TarEntry, size: number): Buffer {
  if (Buffer.byteLength(e.name) > 100) throw new Error(`tar: name over 100 bytes: ${e.name}`);
  const h = Buffer.alloc(BLOCK);
  field(h, 0, 100, e.name);
  octal(h, 100, 8, e.mode);
  octal(h, 108, 8, e.uid);
  octal(h, 116, 8, e.gid);
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0);
  field(h, 148, 8, '        '); // the checksum counts its own field as spaces
  field(h, 156, 1, e.body ? '0' : '5');
  field(h, 257, 8, 'ustar\x0000');
  let sum = 0;
  for (const b of h) sum += b;
  field(h, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return h;
}

/** The entries as one tar archive. */
export function tar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = e.body ?? Buffer.alloc(0);
    parts.push(header(e, body.length), body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(parts);
}
