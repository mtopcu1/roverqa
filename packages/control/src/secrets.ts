// Encrypted secret store: test credentials ({{cred:name}}) per project. AES-256-GCM; the key comes from
// ControlConfig.encryption_key_ref (env:NAME), or a generated dev key file in the data dir.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { CredentialMeta } from '@roverqa/shared';
import type { Db } from './db/migrate.js';
import { all, one, type Row } from './store/rows.js';
import type { Clock } from './util/clock.js';
import { notFound } from './util/errors.js';

export class SecretStore {
  private key: Buffer;
  constructor(
    private db: Db,
    private clock: Clock,
    keyMaterial: string,
  ) {
    this.key = createHash('sha256').update(keyMaterial).digest();
  }

  private meta(r: Row): CredentialMeta {
    return {
      name: r.name,
      description: r.description,
      mask_in_screenshots: r.mask_in_screenshots === 1,
      has_value: r.ciphertext != null,
      updated_at: r.updated_at,
    };
  }

  list(projectId: string): CredentialMeta[] {
    return all<Row>(this.db, "SELECT * FROM secrets WHERE project_id = ? AND kind = 'credential' ORDER BY name", projectId).map((r) =>
      this.meta(r),
    );
  }

  put(projectId: string, name: string, value: string, description: string, mask: boolean): CredentialMeta {
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, nonce);
    const ct = Buffer.concat([c.update(value, 'utf8'), c.final(), c.getAuthTag()]);
    this.db.prepare("DELETE FROM secrets WHERE project_id = ? AND kind = 'credential' AND name = ?").run(projectId, name);
    this.db
      .prepare(
        "INSERT INTO secrets (project_id, name, kind, ciphertext, nonce, description, mask_in_screenshots, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?, ?)",
      )
      .run(projectId, name, ct, nonce, description, mask ? 1 : 0, this.clock.now().toISOString());
    return this.list(projectId).find((m) => m.name === name)!;
  }

  delete(projectId: string, name: string): void {
    const r = this.db.prepare("DELETE FROM secrets WHERE project_id = ? AND kind = 'credential' AND name = ?").run(projectId, name);
    if (r.changes === 0) throw notFound('credential', name);
  }

  /** Decrypted values. Only for job.assign; never log the result. */
  values(projectId: string): { name: string; value: string }[] {
    return all<Row>(
      this.db,
      "SELECT * FROM secrets WHERE project_id = ? AND kind = 'credential' AND ciphertext IS NOT NULL ORDER BY name",
      projectId,
    ).map((r) => {
      const buf: Buffer = r.ciphertext;
      const d = createDecipheriv('aes-256-gcm', this.key, r.nonce);
      d.setAuthTag(buf.subarray(buf.length - 16));
      return { name: r.name, value: Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8') };
    });
  }

  has(projectId: string, name: string): boolean {
    return !!one(this.db, "SELECT 1 FROM secrets WHERE project_id = ? AND kind = 'credential' AND name = ?", projectId, name);
  }
}
