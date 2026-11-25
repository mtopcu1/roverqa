// GitHub App JWT (RS256), signed with Node's crypto. GitHub accepts at most 10 minutes of lifetime; we backdate
// `iat` by 60 s for clock drift and expire after 9 minutes, as GitHub's docs recommend.
import { createPrivateKey, sign } from 'node:crypto';

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** A JWT that authenticates as the app itself (for /app/* endpoints). `iss` is the app id. */
export function appJwt(appId: string, pem: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const data = `${header}.${payload}`;
  const sig = sign('RSA-SHA256', Buffer.from(data), createPrivateKey(pem));
  return `${data}.${b64url(sig)}`;
}
