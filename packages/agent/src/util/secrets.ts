// Resolve SecretRefs on the agent. `env:NAME` reads the environment. `secret:NAME` lives in control's store: control
// resolves the refs a job needs and sends the values in JobAssignment.secrets, held here in memory for that job only
// (never written to disk, never logged). Without a value, callers get null and decide (local vision servers accept
// any key; the claude child falls back to the agent's own CLAUDE_CODE_OAUTH_TOKEN).
let jobSecrets = new Map<string, string>();

/** Hold the current job's resolved secrets (JobAssignment.secrets). Replaces the previous job's. */
export function setJobSecrets(secrets: { ref: string; value: string }[] | undefined): void {
  jobSecrets = new Map((secrets ?? []).map((s) => [s.ref, s.value]));
}

/** Forget the job's secrets when it ends. */
export function clearJobSecrets(): void {
  jobSecrets = new Map();
}

export function resolveSecretRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (ref.startsWith('env:')) return env[ref.slice(4)] ?? null;
  if (ref.startsWith('secret:')) return jobSecrets.get(ref) ?? null;
  return null;
}
