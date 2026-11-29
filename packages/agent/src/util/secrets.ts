// Resolve SecretRefs on the agent. `env:NAME` reads the environment. `secret:NAME` lives in control's store: control
// resolves the refs a job needs and sends the values in JobAssignment.secrets, held in memory by that job's own
// JobSecrets (never written to disk, never logged, never in a module global). Without a value, callers get null and
// decide (local vision servers accept any key; the claude child falls back to the agent's own CLAUDE_CODE_OAUTH_TOKEN).
import { resolveSecretRef as resolveRef } from '@roverqa/shared';

/**
 * One job's secrets. Each job (and the brain attempt of a repro job, which shares its job's values) resolves refs
 * through its own object, so a job that ends late can't change what another job resolves.
 */
export class JobSecrets {
  private readonly values: ReadonlyMap<string, string>;

  constructor(
    secrets: readonly { ref: string; value: string }[] | undefined = [],
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.values = new Map(secrets.map((s) => [s.ref, s.value]));
  }

  /** `env:NAME` from the environment, `secret:NAME` from this job's values; null when unset or empty. */
  resolve(ref: string): string | null {
    return resolveRef(ref, { env: this.env, secret: (name) => this.values.get(`secret:${name}`) });
  }
}
