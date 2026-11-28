// Blobs are served on the dashboard's origin with the admin's cookie. An agent token (held by every agent
// container, which browses untrusted apps) must not be able to plant an HTML or SVG page there (stored XSS).
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { testControl } from './helpers/control.js';

let t: ReturnType<typeof testControl>;
beforeEach(() => {
  t = testControl();
});
afterEach(() => t.close());

async function upload(body: string | Buffer, mime: string): Promise<string> {
  const data = typeof body === 'string' ? Buffer.from(body) : body;
  const sha = createHash('sha256').update(data).digest('hex');
  const res = await t.app.request(`/api/v1/agent/blobs/${sha}`, {
    method: 'PUT',
    body: data,
    headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': mime },
  });
  expect(res.status).toBeLessThan(300);
  return sha;
}

const fetchBlob = (sha: string) => t.app.request(`/api/v1/blobs/${sha}`, { headers: { authorization: `Bearer ${t.apiToken}` } });

describe('blob content types', () => {
  it.each([
    ['text/html', '<script>fetch("/api/v1/tokens",{method:"POST"})</script>'],
    ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
    ['application/xhtml+xml', '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>'],
  ])('never serves an uploaded %s blob as a renderable page', async (mime, body) => {
    const res = await fetchBlob(await upload(body, mime));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
  });

  it('serves rows stored with an uploader-chosen mime (older data) as a download', async () => {
    const sha = await upload('<b>old</b>', 'text/plain');
    t.ctl.db.prepare('UPDATE blobs SET mime = ? WHERE sha256 = ?').run('text/html', sha);
    const res = await fetchBlob(sha);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
  });

  it('still serves screenshots inline as images', async () => {
    // Smallest valid PNG header: signature + IHDR with width/height.
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(4, 16);
    png.writeUInt32BE(3, 20);
    const res = await fetchBlob(await upload(png, 'text/html'));
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('sends anti-framing headers on every response', async () => {
    const res = await t.app.request('/api/v1/health');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});
