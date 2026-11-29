// The session's one way to send a `finding.suspect`: ids, time and masking are filled in here, so the three kinds of
// report (a gated report from the brain, a report the gate couldn't check, a slow response Rover measured itself)
// only say what they found. Credential values in any text the report carries (the brain's words, the gate's vision
// answers) are replaced by their `{{cred:name}}` references before the frame leaves the agent (spec §10).
import type { SuspectReport } from '@roverqa/shared';
import { maskCredentials, maskNullable, type NamedValue } from '../masking/credentials.js';
import { newId, nowIso } from '../util/ids.js';
import type { ControlLink } from './link.js';

/** What a report says; the reporter adds the ids, the time, and masks every text field. */
export type SuspectDraft = Omit<SuspectReport, 'finding_id' | 'project_id' | 'job_id' | 'session_id' | 'reported_at'> & {
  /** Set when the caller already handed the id out (the brain's reply names it). */
  finding_id?: string;
};

export interface SuspectReporterContext {
  projectId: string;
  jobId: string;
  sessionId: string;
  credentials: readonly NamedValue[];
}

export class SuspectReporter {
  constructor(
    private readonly ctx: SuspectReporterContext,
    private readonly link: Pick<ControlLink, 'sendDurable'>,
  ) {}

  /** Mask credential values at any length (what the brain wrote may quote one). */
  mask(text: string): string {
    return maskCredentials(text, this.ctx.credentials, 1);
  }

  /** Send one suspect; returns its finding id. */
  send(d: SuspectDraft): string {
    const { finding_id, gate, ...rest } = d;
    const id = finding_id ?? newId('finding');
    const suspect: SuspectReport = {
      ...rest,
      finding_id: id,
      project_id: this.ctx.projectId,
      job_id: this.ctx.jobId,
      session_id: this.ctx.sessionId,
      title: this.mask(d.title),
      expected: this.mask(d.expected),
      actual: this.mask(d.actual),
      reported_steps: this.mask(d.reported_steps),
      symptom_check: this.mask(d.symptom_check),
      reported_at: nowIso(),
      ...(gate !== undefined ? { gate: gate ? this.maskGate(gate) : gate } : {}),
    };
    this.link.sendDurable('finding.suspect', { suspect });
    return id;
  }

  /** The gate's vision answers can quote the screen: mask credential values in them. */
  private maskGate(gate: NonNullable<SuspectReport['gate']>): NonNullable<SuspectReport['gate']> {
    const creds = this.ctx.credentials;
    return {
      ...gate,
      symptom: gate.symptom ? { ...gate.symptom, explanation: maskCredentials(gate.symptom.explanation, creds) } : gate.symptom,
      act: gate.act
        ? { ...gate.act, verification: { ...gate.act.verification, note: maskNullable(gate.act.verification.note, creds) } }
        : gate.act,
    };
  }
}
