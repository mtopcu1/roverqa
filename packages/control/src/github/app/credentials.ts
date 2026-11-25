// Where control keeps the GitHub App it was given by the manifest flow: as ordinary write-only secrets, so they are
// encrypted at rest, masked in the API and scrubbed from logs like every other secret. Nothing here returns a value
// to a caller outside control.
import type { Redactor } from '../../credentials/redact.js';

export const APP_SECRETS = {
  id: 'GITHUB_APP_ID',
  slug: 'GITHUB_APP_SLUG',
  pem: 'GITHUB_APP_PRIVATE_KEY',
  webhookSecret: 'GITHUB_APP_WEBHOOK_SECRET',
  installationId: 'GITHUB_APP_INSTALLATION_ID',
} as const;

export interface AppCredentials {
  id: string;
  slug: string;
  pem: string;
  /** Recorded by the setup callback; null until the app is installed (the provider then looks it up per repo). */
  installationId: string | null;
}

/** The part of the secret store the app code needs. */
export interface AppSecretStore {
  resolve(ref: string): string | null;
  putSecret(
    name: string,
    body: {
      value: string;
      kind: 'other';
      description: string;
      label: string | null;
      expires_at: string | null;
      mask_in_screenshots: boolean;
    },
  ): unknown;
  getSecret(name: string): unknown | null;
  deleteSecret(name: string, force?: boolean): void;
}

/** The connected app, or null when there is none (id, slug and key are all required). */
export function readAppCredentials(store: AppSecretStore, redactor?: Redactor): AppCredentials | null {
  const id = store.resolve(`secret:${APP_SECRETS.id}`);
  const slug = store.resolve(`secret:${APP_SECRETS.slug}`);
  const pem = store.resolve(`secret:${APP_SECRETS.pem}`);
  if (!id || !slug || !pem) return null;
  if (redactor) redactPem(redactor, pem);
  return { id, slug, pem, installationId: store.resolve(`secret:${APP_SECRETS.installationId}`) };
}

const DESCRIPTIONS: Record<keyof typeof APP_SECRETS, string> = {
  id: 'GitHub App id (Settings → GitHub & issues → Connect GitHub)',
  slug: 'GitHub App slug (its URL name)',
  pem: 'GitHub App private key: signs the short-lived installation tokens',
  webhookSecret: 'GitHub App webhook secret (unused while webhooks are off)',
  installationId: 'GitHub App installation id on your account or org',
};

export function writeAppSecret(store: AppSecretStore, which: keyof typeof APP_SECRETS, value: string): void {
  store.putSecret(APP_SECRETS[which], {
    value,
    kind: 'other',
    description: DESCRIPTIONS[which],
    label: null,
    expires_at: null,
    mask_in_screenshots: true,
  });
}

/** Delete every stored app secret (Disconnect). */
export function clearAppCredentials(store: AppSecretStore): void {
  for (const name of Object.values(APP_SECRETS)) if (store.getSecret(name)) store.deleteSecret(name, true);
}

/**
 * The store already scrubs the whole PEM from log lines; also scrub each of its base64 lines, so a log line that
 * holds only a fragment of the key (a wrapped error, a truncated dump) is still clean.
 */
export function redactPem(redactor: Redactor, pem: string): void {
  for (const line of pem.split(/\r?\n/)) {
    const l = line.trim();
    if (l && !l.startsWith('-----')) redactor.add(l);
  }
}
