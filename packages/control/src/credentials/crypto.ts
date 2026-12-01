// Secret-store key and AES-256-GCM. The key never lives in the database: it comes from ROVER_SECRET_KEY, a key file
// (ROVER_SECRET_KEY_FILE) or the config's encryption_key_ref. Control refuses to start without one.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseSecretRef } from '@roverqa/shared';
import { StartupError } from '../util/errors.js';

export const KEY_ENV = 'ROVER_SECRET_KEY';
export const KEY_FILE_ENV = 'ROVER_SECRET_KEY_FILE';
export const KEY_HINT = `Generate one with:  openssl rand -base64 32
then set it as ${KEY_ENV}=<key> (or put it in a file outside the data dir and set ${KEY_FILE_ENV}=<path>).
Keep it: without it the stored secrets can't be read.`;

/** Thrown when no usable key is configured, or the key doesn't match the database. Message is user-facing. */
export class SecretKeyError extends StartupError {}

const VERSION = 1;
const NONCE = 12;
const TAG = 16;

/**
 * Turn key material into a 32-byte key: 64 hex chars or base64 of 32 bytes are used as-is; any other string of at
 * least 24 characters is stretched with HKDF-SHA256 (passphrase-style keys from older setups).
 */
export function parseKey(material: string, source: string): Buffer {
  const m = material.trim();
  if (/^[0-9a-fA-F]{64}$/.test(m)) return Buffer.from(m, 'hex');
  if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(m)) {
    const b = Buffer.from(m.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return b;
  }
  if (m.length >= 24) return Buffer.from(hkdfSync('sha256', m, 'roverqa-secret-store', 'aes-256-gcm-v1', 32));
  throw new SecretKeyError(`${source} is too short (${m.length} characters; need a 32-byte key).\n${KEY_HINT}`);
}

/** Find the key: ROVER_SECRET_KEY, then ROVER_SECRET_KEY_FILE, then the config's `env:NAME` ref. */
export function loadSecretKey(opts: { env?: NodeJS.ProcessEnv; configRef?: string | null } = {}): Buffer {
  const env = opts.env ?? process.env;
  if (env[KEY_ENV]) return parseKey(env[KEY_ENV], KEY_ENV);
  const file = env[KEY_FILE_ENV];
  if (file) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      throw new SecretKeyError(`${KEY_FILE_ENV}=${file} can't be read (${(e as NodeJS.ErrnoException).code ?? 'error'}).\n${KEY_HINT}`);
    }
    return parseKey(text, `key file ${file}`);
  }
  // Only an `env:` ref can hold the key: the store it unlocks can't hold its own key.
  const ref = opts.configRef ? parseSecretRef(opts.configRef) : null;
  const value = ref?.source === 'env' ? env[ref.name] : undefined;
  if (ref && value) return parseKey(value, ref.name);
  throw new SecretKeyError(`No secret-store key: control won't start without one.\n${KEY_HINT}`);
}

/** Non-secret fingerprint of a key, stored once so a wrong key is caught at start instead of on first use. */
export function keyFingerprint(key: Buffer): string {
  return createHmac('sha256', key).update('roverqa-secret-key-check-v1').digest('hex').slice(0, 32);
}

/** version(1) | nonce(12) | ciphertext | tag(16). `aad` binds the ciphertext to its row (scope + name). */
export function encrypt(key: Buffer, plaintext: string, aad: string): Buffer {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), nonce, ct, c.getAuthTag()]);
}

/** Throws on a wrong key, tampered bytes or a ciphertext moved to another row. */
export function decrypt(key: Buffer, blob: Buffer, aad: string): string {
  if (blob.length < 1 + NONCE + TAG || blob[0] !== VERSION) throw new Error('unknown secret format');
  const nonce = blob.subarray(1, 1 + NONCE);
  const tag = blob.subarray(blob.length - TAG);
  // authTagLength pins the tag at 16 bytes, so a truncated (easier to forge) tag is refused, not checked.
  const d = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(1 + NONCE, blob.length - TAG)), d.final()]).toString('utf8');
}

/** Masked hint for the dashboard: last 4 characters, or `local` when the value is too short to show any of it. */
export function maskedHint(value: string): string {
  return value.length >= 12 ? `••••${value.slice(-4)}` : 'local';
}
