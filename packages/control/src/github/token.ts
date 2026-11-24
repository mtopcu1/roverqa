// Resolve the GitHub token reference at the point of use (never stored resolved, never logged).
// `env:NAME` reads the environment. `secret:NAME` goes through control's secret store when it offers a resolver
// (the settings session's write-only store); until then it falls back to the env var ROVERQA_SECRET_<NAME>.

export interface SecretResolver {
  resolveRef?: (ref: string) => string | null;
}

export function resolveSecretRef(ref: string, store: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (ref.startsWith('env:')) return env[ref.slice(4)] || null;
  if (ref.startsWith('secret:')) {
    const fromStore = (store as SecretResolver | null)?.resolveRef?.(ref);
    if (fromStore) return fromStore;
    const name = ref
      .slice(7)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '_');
    return env[`ROVERQA_SECRET_${name}`] || null;
  }
  return null;
}
