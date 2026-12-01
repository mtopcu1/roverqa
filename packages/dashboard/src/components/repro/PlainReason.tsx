// A verification reason in plain words (data/verification-wording.ts), with the line as stored under a collapsed
// Details, for whoever needs the internal string (a bug report, the engine's logs).
import type { Finding } from '@roverqa/shared';
import { findingReason } from '../../data/derive.js';
import { plainWording } from '../../data/verification-wording.js';

/** The stored line, collapsed; nothing when the plain wording says the same. */
function RawReason({ raw, shown }: { raw: string | null; shown: string }) {
  const line = raw?.trim();
  if (!line || line === shown) return null;
  return (
    <details className="raw-reason" data-testid="raw-reason">
      <summary>Details</summary>
      <code>{line}</code>
    </details>
  );
}

/** A reason that may be a verification reason: the plain line, then the stored one under Details. */
export function PlainReason({ raw }: { raw: string }) {
  const shown = plainWording(raw);
  return (
    <>
      {shown}
      <RawReason raw={raw} shown={shown} />
    </>
  );
}

type ReasonOf = Pick<Finding, 'status' | 'repro_attempts' | 'history' | 'gate' | 'inconclusive_reason'>;

/** Why a finding has no action to take right now (`findingReason`); an inconclusive one keeps its stored reason. */
export function FindingReason({ finding: f }: { finding: ReasonOf }) {
  const reason = findingReason(f);
  if (!reason) return null;
  const raw = f.status === 'inconclusive' ? f.inconclusive_reason?.trim() || f.history.at(-1)?.note?.trim() || null : null;
  return (
    <div className="meta finding-reason" data-testid="finding-reason">
      {reason}
      <RawReason raw={raw} shown={reason.replace(/^Inconclusive: /, '')} />
    </div>
  );
}
