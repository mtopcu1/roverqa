// job.assign frames carry secret values (credentials, resolved `secret:` refs). Control's outbox persists durable
// frames for resend, so the stored copy has the values removed and they are resolved again when the frame is resent.
import type { JobAssignment } from '@roverqa/shared';
import type { SecretStore } from './store.js';

/** Copy for the outbox: credential values and resolved secrets blanked. */
export function stripAssignmentSecrets(a: JobAssignment): JobAssignment {
  return { ...a, credentials: a.credentials.map((c) => ({ ...c, value: '' })), secrets: [] };
}

/** Refs in a job's config whose values the agent needs from control. */
export function assignmentRefs(a: Pick<JobAssignment, 'brain' | 'vision'>): string[] {
  return [a.brain.oauth_token_ref, a.vision.insight.api_key_ref, a.vision.locate?.api_key_ref ?? ''].filter(Boolean);
}

/** Fill in current values at send time (point of use). */
export function hydrateAssignmentSecrets(a: JobAssignment, store: SecretStore): JobAssignment {
  return { ...a, credentials: store.values(a.job.project_id), secrets: store.jobSecrets(assignmentRefs(a)) };
}
