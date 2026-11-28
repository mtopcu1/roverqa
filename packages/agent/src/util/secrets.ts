// Resolve SecretRefs on the agent. `env:NAME` reads the environment. `secret:NAME` lives in control's store: control
// resolves the refs a job needs and sends the values in JobAssignment.secrets, held here in memory for that job only
// (never written to disk, never logged). Without a value, callers get null and decide (local vision servers accept
// any key; the claude child falls back to the agent's own CLAUDE_CODE_OAUTH_TOKEN).
import { resolveSecretRef as resolveRef } from '@roverqa/shared';

let jobSecrets = new Map<string, string>();

/** Hold the current job's resolved secrets (JobAssignment.secrets). Replaces the previous job's. */
export function setJobSecrets(secrets: { ref: string; value: string }[] | undefined): void {
  jobSecrets = new Map((secrets ?? []).map((s) => [s.ref, s.value]));
}

/** Forget the job's secrets when it ends. */
export function clearJobSecrets(): void {
  jobSecrets = new Map();
}

/**
 * Hold a job's secrets and return the function that puts back what was held before. A JobRunner nested in another
 * job (the brain attempt of a repro job) must restore the outer job's secrets when it ends, not clear them.
 */
export function holdJobSecrets(secrets: { ref: string; value: string }[] | undefined): () => void {
  const before = jobSecrets;
  setJobSecrets(secrets);
  return () => {
    jobSecrets = before;
  };
}

/** `env:NAME` from this process's env, `secret:NAME` from the job's secrets; null when unset or empty. */
export function resolveSecretRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveRef(ref, { env, secret: (name) => jobSecrets.get(`secret:${name}`) });
}
