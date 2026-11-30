// Where config refers to secrets (`secret:NAME` / `env:NAME`), for the "used by" column and delete protection.
import { type ProjectConfig, parseSecretRef, type SecretMeta } from '@roverqa/shared';
import type { SettingsT } from '../settings.js';

export type SecretUse = SecretMeta['used_by'][number];

export function configRefs(settings: SettingsT, projects: ProjectConfig[]): SecretUse[] {
  const out: SecretUse[] = [
    { ref: settings.brain.oauth_token_ref, path: 'settings.brain.oauth_token_ref', label: 'Brain (Claude)' },
    ...settings.vision_endpoints.map((e) => ({
      ref: e.api_key_ref,
      path: `settings.vision_endpoints[${e.id}].api_key_ref`,
      label: `Vision · ${e.name}`,
    })),
  ];
  for (const p of projects) {
    if (p.github) out.push({ ref: p.github.token_ref, path: `projects[${p.id}].github.token_ref`, label: `GitHub · ${p.name}` });
  }
  return out;
}

/** The secret name of a `secret:NAME` ref, or null for `env:` refs. */
export function secretName(ref: string): string | null {
  const p = parseSecretRef(ref);
  return p?.source === 'secret' ? p.name : null;
}

/** Text that depends on where a ref is read: `env:NAME` from control's environment, anything else from the secret NAME. */
export function byRefSource<T>(ref: string, by: { secret: (name: string) => T; env: (name: string) => T }): T {
  const p = parseSecretRef(ref);
  return p?.source === 'env' ? by.env(p.name) : by.secret(p?.name ?? ref);
}
