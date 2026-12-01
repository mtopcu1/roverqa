// The verification verdict reached and not applied yet (findings.pending_verdict_json), shared by every verification
// engine: the findings flow moves the finding with it, then clears it in the same transaction. It is stored on the
// finding, so a restart or a throw does not lose it.
import { z } from 'zod';
import type { Db } from '../db/migrate.js';
import { json, one } from '../store/rows.js';

/** The finding-level outcome of a verification, stored on the finding and applied by the findings flow. */
export interface Verdict {
  status: 'reproduced' | 'flaky' | 'not_reproduced' | 'inconclusive';
  /** One line for the finding's history ("layer 1 (direct): 3/3 attempts reproduced"). */
  summary: string;
  /** inconclusive: why no attempt reached the trigger. */
  reason: string | null;
}

const VerdictSchema = z.object({
  status: z.enum(['reproduced', 'flaky', 'not_reproduced', 'inconclusive']),
  summary: z.string(),
  reason: z.string().nullable(),
}) satisfies z.ZodType<Verdict>;

export function pendingVerdict(db: Db, findingId: string): Verdict | null {
  const r = one<{ v: string | null }>(db, 'SELECT pending_verdict_json AS v FROM findings WHERE id = ?', findingId);
  return r?.v ? VerdictSchema.parse(JSON.parse(r.v)) : null;
}

export function setPendingVerdict(db: Db, findingId: string, v: Verdict): void {
  db.prepare('UPDATE findings SET pending_verdict_json = ? WHERE id = ?').run(json(v), findingId);
}

export function clearPendingVerdict(db: Db, findingId: string): void {
  db.prepare('UPDATE findings SET pending_verdict_json = NULL WHERE id = ?').run(findingId);
}
