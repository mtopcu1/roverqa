// Resolve SecretRefs on the agent. `env:NAME` reads the environment; `secret:name` lives in control's store and
// is never resolvable here, so callers get null and decide (local vision servers accept any key).
export function resolveSecretRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (ref.startsWith('env:')) return env[ref.slice(4)] ?? null;
  return null;
}
