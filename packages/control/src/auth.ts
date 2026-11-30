// Access (decision R10): one admin with a password set at first start → session cookie; bearer API tokens for
// automation; agent tokens (separate scope) only for the agent transport. Only token hashes are stored.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { MIN_ADMIN_PASSWORD_LENGTH } from '@roverqa/shared';
import type { Db } from './db/migrate.js';
import { all, one, type RowOf } from './store/rows.js';
import type { Clock } from './util/clock.js';
import { ControlError } from './util/errors.js';
import { newId, sha256Hex } from './util/ids.js';

export const SESSION_COOKIE = 'roverqa_session';
export const SESSION_TTL_MS = 7 * 24 * 3600_000;

export interface ApiTokenView {
  id: string;
  name: string;
  scope: 'api' | 'agent';
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export type Caller = { via: 'session' } | { via: 'token'; token_id: string; name: string };

const tokenView = (r: RowOf<'api_tokens'>): ApiTokenView => ({
  id: r.id,
  name: r.name,
  scope: r.scope as ApiTokenView['scope'],
  created_at: r.created_at,
  last_used_at: r.last_used_at,
  revoked_at: r.revoked_at,
});

/** Longest admin password control hashes. */
export const MAX_PASSWORD_LENGTH = 1024;

export class Auth {
  constructor(
    private db: Db,
    private clock: Clock,
  ) {}

  private now() {
    return this.clock.now().toISOString();
  }

  isFirstStart(): boolean {
    return !one(this.db, 'SELECT 1 FROM admin WHERE id = 1');
  }

  setPassword(password: string): void {
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 32);
    this.db
      .prepare('INSERT OR REPLACE INTO admin (id, password_hash, created_at) VALUES (1, ?, ?)')
      .run(`scrypt$${salt.toString('hex')}$${hash.toString('hex')}`, this.now());
  }

  checkPassword(password: string): boolean {
    const r = one<{ password_hash: string }>(this.db, 'SELECT password_hash FROM admin WHERE id = 1');
    if (!r) return false;
    const [, saltHex, hashHex] = r.password_hash.split('$');
    const expected = Buffer.from(hashHex!, 'hex');
    const got = scryptSync(password, Buffer.from(saltHex!, 'hex'), expected.length);
    return timingSafeEqual(expected, got);
  }

  /**
   * Apply ROVERQA_ADMIN_PASSWORD at start: it sets the password on first start, and replaces it later when it no
   * longer matches (then every session is signed out). Returns what happened.
   */
  applyEnvPassword(password: string): 'set' | 'changed' | 'unchanged' {
    if (this.isFirstStart()) {
      this.setPassword(password);
      return 'set';
    }
    if (this.checkPassword(password)) return 'unchanged';
    this.setPassword(password);
    this.logoutAll();
    return 'changed';
  }

  /**
   * Change the password: needs the current one. Every session except `keepSessionId` (the caller's, if any) is
   * signed out.
   */
  changePassword(current: string, next: string, keepSessionId: string | null): void {
    if (!this.checkPassword(current)) throw new ControlError('forbidden', 'current password is wrong');
    if (next.length < MIN_ADMIN_PASSWORD_LENGTH)
      throw new ControlError('bad_request', `new password: at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`);
    if (next === current) throw new ControlError('bad_request', 'new password is the same as the current one');
    this.setPassword(next);
    this.db.prepare('DELETE FROM admin_sessions WHERE id != ?').run(keepSessionId ? sha256Hex(keepSessionId) : '');
  }

  /** Sign out every session, including the caller's. Returns how many were signed out. */
  logoutAll(): number {
    return this.db.prepare('DELETE FROM admin_sessions').run().changes as number;
  }

  /** Login. On first start the given password becomes the admin password. */
  login(password: string): { session_id: string; expires_at: string } {
    // scrypt runs on whatever arrives: bound it before hashing.
    if (password.length > MAX_PASSWORD_LENGTH)
      throw new ControlError('bad_request', `password too long (at most ${MAX_PASSWORD_LENGTH} characters)`);
    if (this.isFirstStart()) {
      if (password.length < MIN_ADMIN_PASSWORD_LENGTH)
        throw new ControlError('bad_request', `password: at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`);
      this.setPassword(password);
    } else if (!this.checkPassword(password)) throw new ControlError('unauthorized', 'wrong password');
    this.db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(this.now());
    const id = randomBytes(24).toString('base64url');
    const expires_at = new Date(this.clock.now().getTime() + SESSION_TTL_MS).toISOString();
    this.db.prepare('INSERT INTO admin_sessions (id, expires_at) VALUES (?, ?)').run(sha256Hex(id), expires_at);
    return { session_id: id, expires_at };
  }

  logout(sessionId: string): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(sha256Hex(sessionId));
  }

  checkSession(sessionId: string): boolean {
    const r = one<{ expires_at: string }>(this.db, 'SELECT expires_at FROM admin_sessions WHERE id = ?', sha256Hex(sessionId));
    return !!r && r.expires_at > this.now();
  }

  createToken(name: string, scope: 'api' | 'agent'): { token: ApiTokenView; secret: string } {
    const secret = `rq${scope === 'agent' ? 'a' : 'k'}_${randomBytes(24).toString('base64url')}`;
    const id = newId('apiToken', this.clock.now().getTime());
    this.db
      .prepare('INSERT INTO api_tokens (id, name, scope, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, scope, sha256Hex(secret), this.now());
    return { token: this.token(id)!, secret };
  }

  token(id: string): ApiTokenView | null {
    const r = one<RowOf<'api_tokens'>>(this.db, 'SELECT * FROM api_tokens WHERE id = ?', id);
    return r ? tokenView(r) : null;
  }

  tokens(): ApiTokenView[] {
    return all<RowOf<'api_tokens'>>(this.db, 'SELECT * FROM api_tokens ORDER BY created_at, id').map(tokenView);
  }

  revoke(id: string): void {
    const r = this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this.now(), id);
    if (r.changes === 0 && !this.token(id)) throw new ControlError('not_found', `token ${id} not found`);
  }

  /** Resolve a bearer secret. Returns null for unknown secrets; `revoked` when it was revoked. */
  verifyToken(
    secret: string,
    scope: 'api' | 'agent',
  ): { status: 'ok'; token: ApiTokenView } | { status: 'unknown' | 'revoked' | 'wrong_scope' } {
    const r = one<RowOf<'api_tokens'>>(this.db, 'SELECT * FROM api_tokens WHERE token_hash = ?', sha256Hex(secret));
    if (!r) return { status: 'unknown' };
    if (r.revoked_at) return { status: 'revoked' };
    if (r.scope !== scope) return { status: 'wrong_scope' };
    this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(this.now(), r.id);
    return { status: 'ok', token: tokenView(r) };
  }
}

export function bearer(header: string | undefined | null): string | null {
  const m = header ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  return m ? m[1]!.trim() : null;
}
