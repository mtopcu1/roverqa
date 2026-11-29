// The secret store (write-only, AES-256-GCM at rest). Two scopes in one table:
// - global secrets, referenced from config as `secret:NAME` (API keys, the Claude token, GitHub token);
// - project credentials, typed by agents via `{{cred:name}}` (test accounts).
// Values leave this class only through resolve()/credentialValues(), at the point of use; never through the API.
import { type ApiBody, type CredentialMeta, type JobAssignment, parseSecretRef, type SecretMeta } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { conflict, notFound } from '../util/errors.js';
import { decrypt, encrypt, keyFingerprint, maskedHint, SecretKeyError } from './crypto.js';
import type { Redactor } from './redact.js';
import { type SecretUse, secretName } from './refs.js';

/** write() is the only writer and always sets updated_at (the column is nullable only in the first migration). */
type SecretRow = RowOf<'secrets'> & { updated_at: string };
type PutSecret = Required<Omit<ApiBody<'putSecret'>, 'value'>> & { value: string };
type Scope = { project: string | null; kind: 'secret' | 'credential' };

const KEY_CHECK = 'internal:secret_key_check';

export class SecretStore {
  /** Called after every write or delete of a global secret, with its name (health drops what it cached for it). */
  onWrite: ((name: string) => void) | null = null;

  constructor(
    private db: Db,
    private clock: Clock,
    private key: Buffer,
    private redactor: Redactor,
    /** Current config refs, for `used_by` and delete protection. */
    private uses: () => SecretUse[] = () => [],
    private warn: (msg: string) => void = () => {},
    /** Control's environment, for `env:NAME` refs and the `ROVERQA_SECRET_<NAME>` fallback. */
    private env: NodeJS.ProcessEnv = process.env,
  ) {
    this.checkKey();
    // Every stored value is known to the log redactor from the start.
    for (const r of all<SecretRow>(this.db, 'SELECT * FROM secrets WHERE ciphertext IS NOT NULL')) {
      const v = this.open(r);
      if (v !== null) this.redactor.add(v);
    }
  }

  /** The first start stores a key fingerprint; later starts with another key fail here, not on first use. */
  private checkKey(): void {
    const fp = keyFingerprint(this.key);
    const row = one<{ value_json: string }>(this.db, 'SELECT value_json FROM settings WHERE key = ?', KEY_CHECK);
    if (!row) {
      this.db
        .prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(KEY_CHECK, JSON.stringify(fp), this.clock.now().toISOString());
      return;
    }
    if (JSON.parse(row.value_json) !== fp)
      throw new SecretKeyError(
        'The secret-store key does not match the key this database was created with. Set ROVER_SECRET_KEY back to the original key (stored secrets cannot be read with another one).',
      );
  }

  private aad(r: { project_id: string | null; kind: string; name: string }): string {
    return `${r.project_id ?? ''}:${r.kind}:${r.name}`;
  }

  private open(r: SecretRow): string | null {
    if (!r.ciphertext) return null;
    try {
      return decrypt(this.key, r.ciphertext, this.aad(r));
    } catch {
      this.warn(`secret ${r.kind}:${r.name} can't be decrypted (written with another key or format); set it again`);
      return null;
    }
  }

  private row(s: Scope, name: string): SecretRow | undefined {
    return one<SecretRow>(
      this.db,
      'SELECT * FROM secrets WHERE COALESCE(project_id, ?) = ? AND kind = ? AND name = ?',
      '',
      s.project ?? '',
      s.kind,
      name,
    );
  }

  private write(s: Scope, name: string, value: string, meta: Omit<PutSecret, 'value'>): void {
    const now = this.clock.now().toISOString();
    const old = this.row(s, name);
    const ct = encrypt(this.key, value, this.aad({ project_id: s.project, kind: s.kind, name }));
    this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM secrets WHERE COALESCE(project_id, ?) = ? AND kind = ? AND name = ?')
        .run('', s.project ?? '', s.kind, name);
      this.db
        .prepare(
          `INSERT INTO secrets (project_id, name, kind, ciphertext, nonce, description, mask_in_screenshots, updated_at,
                                secret_kind, label, hint, created_at, expires_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          s.project,
          name,
          s.kind,
          ct,
          meta.description,
          meta.mask_in_screenshots ? 1 : 0,
          now,
          meta.kind,
          meta.label,
          maskedHint(value),
          old?.created_at ?? now,
          meta.expires_at,
        );
    })();
    if (old) {
      const prev = this.open(old);
      if (prev !== null && prev !== value) this.redactor.remove(prev);
    }
    this.redactor.add(value);
  }

  // ------------------------------------------------------------------------------------------- global secrets

  private secretMeta(r: SecretRow, uses: SecretUse[]): SecretMeta {
    return {
      name: r.name,
      kind: r.secret_kind as SecretMeta['kind'],
      description: r.description,
      label: r.label ?? null,
      hint: r.hint,
      mask_in_screenshots: r.mask_in_screenshots === 1,
      created_at: r.created_at ?? r.updated_at,
      updated_at: r.updated_at,
      expires_at: r.expires_at ?? null,
      used_by: uses.filter((u) => secretName(u.ref) === r.name),
    };
  }

  listSecrets(): SecretMeta[] {
    const uses = this.uses();
    return all<SecretRow>(this.db, "SELECT * FROM secrets WHERE project_id IS NULL AND kind = 'secret' ORDER BY name").map((r) =>
      this.secretMeta(r, uses),
    );
  }

  getSecret(name: string): SecretMeta | null {
    const r = this.row({ project: null, kind: 'secret' }, name);
    return r ? this.secretMeta(r, this.uses()) : null;
  }

  putSecret(name: string, body: PutSecret): SecretMeta {
    this.write({ project: null, kind: 'secret' }, name, body.value, body);
    this.onWrite?.(name);
    return this.getSecret(name)!;
  }

  /** Delete; refuses (409) while config still references it unless `force`. */
  deleteSecret(name: string, force = false): void {
    const r = this.row({ project: null, kind: 'secret' }, name);
    if (!r) throw notFound('secret', name);
    const users = this.uses().filter((u) => secretName(u.ref) === name);
    if (users.length > 0 && !force)
      throw conflict(
        `secret ${name} is still used by ${users.map((u) => u.label).join(', ')}; change those first or delete with force=true`,
        {
          used_by: users,
        },
      );
    const v = this.open(r);
    if (v !== null) this.redactor.remove(v);
    this.db.prepare("DELETE FROM secrets WHERE project_id IS NULL AND kind = 'secret' AND name = ?").run(name);
    this.onWrite?.(name);
  }

  /** Record a learned expiry (e.g. from the GitHub token check). */
  setExpiry(name: string, expiresAt: string | null): void {
    this.db.prepare("UPDATE secrets SET expires_at = ? WHERE project_id IS NULL AND kind = 'secret' AND name = ?").run(expiresAt, name);
  }

  /**
   * Resolve a SecretRef at the point of use; the only resolver in control. `env:NAME` → control's own env;
   * `secret:NAME` → the decrypted value, else `ROVERQA_SECRET_<NAME>` from control's env (NAME upper-cased, other
   * characters as `_`). null when unset or empty. Never log or return the result through the API.
   */
  resolve(ref: string, env: NodeJS.ProcessEnv = this.env): string | null {
    const p = parseSecretRef(ref);
    if (!p) return null;
    if (p.source === 'env') return this.fromEnv(env[p.name]);
    const name = p.name;
    const r = this.row({ project: null, kind: 'secret' }, name);
    const stored = r ? this.open(r) : null;
    if (stored) return stored;
    return this.fromEnv(env[`ROVERQA_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]);
  }

  /** A key read from control's own env is as secret as a stored one: the log redactor learns it too. */
  private fromEnv(value: string | undefined): string | null {
    if (!value) return null;
    this.redactor.add(value);
    return value;
  }

  /** `secret:` refs a job's config uses, resolved for JobAssignment.secrets. `env:` refs stay on the agent's side. */
  jobSecrets(refs: (string | null | undefined)[]): NonNullable<JobAssignment['secrets']> {
    const out: NonNullable<JobAssignment['secrets']> = [];
    for (const ref of new Set(refs.filter((r): r is string => !!r && secretName(r) !== null))) {
      const value = this.resolve(ref);
      if (value !== null) out.push({ ref, value });
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------- project credentials

  private credMeta(r: SecretRow): CredentialMeta {
    return {
      name: r.name,
      description: r.description,
      mask_in_screenshots: r.mask_in_screenshots === 1,
      has_value: r.ciphertext != null,
      updated_at: r.updated_at,
    };
  }

  /** Project credentials ({{cred:name}}): names and metadata only. */
  list(projectId: string): CredentialMeta[] {
    return all<SecretRow>(this.db, "SELECT * FROM secrets WHERE project_id = ? AND kind = 'credential' ORDER BY name", projectId).map((r) =>
      this.credMeta(r),
    );
  }

  put(projectId: string, name: string, value: string, description: string, mask: boolean): CredentialMeta {
    this.write({ project: projectId, kind: 'credential' }, name, value, {
      kind: 'login',
      description,
      label: null,
      expires_at: null,
      mask_in_screenshots: mask,
    });
    return this.credMeta(this.row({ project: projectId, kind: 'credential' }, name)!);
  }

  delete(projectId: string, name: string): void {
    const r = this.row({ project: projectId, kind: 'credential' }, name);
    if (!r) throw notFound('credential', name);
    const v = this.open(r);
    if (v !== null) this.redactor.remove(v);
    this.db.prepare("DELETE FROM secrets WHERE project_id = ? AND kind = 'credential' AND name = ?").run(projectId, name);
  }

  has(projectId: string, name: string): boolean {
    return !!this.row({ project: projectId, kind: 'credential' }, name);
  }

  /** Decrypted credential values for job.assign only (in memory, never logged). */
  values(projectId: string): JobAssignment['credentials'] {
    return all<SecretRow>(
      this.db,
      "SELECT * FROM secrets WHERE project_id = ? AND kind = 'credential' AND ciphertext IS NOT NULL ORDER BY name",
      projectId,
    ).flatMap((r) => {
      const value = this.open(r);
      return value === null ? [] : [{ name: r.name, value, mask_in_screenshots: r.mask_in_screenshots === 1 }];
    });
  }
}
