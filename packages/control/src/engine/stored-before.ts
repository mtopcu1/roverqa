// The one reader of what control stored before leads were kept as sent: the leads in `engine_leads` and the
// verification of a finding in `engine_verifications`. Frozen: nothing writes these rows any more, and nothing but
// this file knows the shape they were stored in. It reads the few fields it shows and gives them out in the shapes
// of today (the lead and the verdict as a checker sends them), marked read only, so every other part of control and
// the dashboard has one lead shape to deal with. What a row of before never held is filled in by the rules below,
// each written where it is applied; nothing here is sent to a checker or checked again.
import {
  type Finding,
  type FindingCheck,
  type FindingVerification,
  type LEAD_ORACLES,
  LeadId,
  LeadV2,
  ReproStep,
  type SentLead,
  type Unknown,
  unknown,
  Verdict,
} from '@roverqa/shared';
import { z } from 'zod';
import type { Db } from '../db/migrate.js';
import { type VerificationReport, verificationReport } from '../findings/verification-report.js';
import { all, one, type RowOf } from '../store/rows.js';

type Oracle = (typeof LEAD_ORACLES)[number];
type Result = Verdict['verdict'];

/** Why a lead of before is closed, when its row has no note of its own. */
export const KEPT_FROM_BEFORE = 'raised before leads were kept as sent: kept read only';
/** The gate reason of a lead that was shown as a warning and never sent to verification. */
const SHOWN_AS_WARNING = 'shown as a warning, not sent to verification';

const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);
const parsed = (json: string | null): unknown => {
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// Leads

/** The fields of a lead of before that are shown. */
const LeadOfBefore = z.object({
  id: z.string(),
  fact_id: z.string().optional(),
  action: z.object({ element: z.object({ element_id: z.string() }).nullish() }).optional(),
  before: z.object({ screen_id: z.string().nullish(), state_id: z.string().nullish(), screen_name: z.string().nullish() }),
  expected: z.object({ effect: z.string() }),
  observed: z.object({ effect: z.string(), measurement: z.object({ metric: z.string() }).optional() }),
  confidence: z.object({ score: z.number(), reason_code: z.string() }),
  oracle: z.object({ layer: z.string(), rule_id: z.string().optional(), match_level: z.string().optional() }),
});

/**
 * The oracle of today for an oracle layer of before: a written rule is a rule, the app compared with itself is its
 * history. A judgement without a rule or a history was the engine's own, not a claim of an agent (a claim names its
 * report), so it is shown with the rules.
 */
const oracleOf = (layer: string | null): Oracle => (layer === 'app_vs_itself' ? 'history' : 'rule');

/**
 * The lead of today for a lead of before, or null when the row does not hold a lead that can be shown.
 * - The key is the group key control stored then (else the lead id), marked so it never meets a key of today.
 * - The defect is the metric that was measured, anchored to the element acted on, else to the screen.
 * - The trigger input: a lead of before named an act and no input. The id of that act is given in the form of an
 *   input id; control holds no input under it.
 * - The gate: a lead compared with the app's history was shown as a warning and verified only when a person sent
 *   it, so it is held unless it has a finding.
 */
function leadOfBefore(r: RowOf<'engine_leads'>): LeadV2 | null {
  const old = LeadOfBefore.safeParse(parsed(r.lead_json));
  if (!old.success) return null;
  const o = old.data;
  const screen = o.before.screen_id ?? 'unknown';
  const element = o.action?.element?.element_id;
  const act = /^afc_([0-9A-Za-z]{4,40})$/.exec(o.fact_id ?? '')?.[1];
  const input = `inp_${act ?? '0000'}`;
  const held = o.oracle.layer === 'app_vs_itself' && !r.finding_id;
  const lead = LeadV2.safeParse({
    id: o.id,
    oracle: oracleOf(o.oracle.layer),
    defect_key: {
      class: o.observed.measurement?.metric ?? 'unknown',
      anchor: element ? { type: 'element', value: cut(element, 300) } : { type: 'screen', value: cut(o.before.screen_name || screen, 300) },
      screen_id: screen,
    },
    key: cut(`before:${r.group_key ?? o.id}`, 128),
    expectation: { id: cut(o.oracle.rule_id ?? o.oracle.match_level ?? o.oracle.layer, 300), text: o.expected.effect },
    observed: { text: o.observed.effect },
    trigger: { input_id: input, seen_at_input_id: input, setup: [] },
    screen_id: screen,
    state_id: o.before.state_id ?? screen,
    confidence: o.confidence.score,
    reason_code: o.confidence.reason_code,
    gate: held ? { type: 'held', reason: SHOWN_AS_WARNING } : { type: 'passed' },
    sightings: [],
  });
  return lead.success ? lead.data : null;
}

/**
 * The leads of a project stored before, oldest first, as the list of leads shows them: dismissed when a person
 * dismissed them then, else closed (with the note of the row, or that they are kept from before). The verdict is the
 * one stored for their finding.
 */
export function leadsOfBefore(db: Db, projectId: string): SentLead[] {
  const rows = all<RowOf<'engine_leads'>>(db, 'SELECT * FROM engine_leads WHERE project_id = ? ORDER BY raised_at, lead_id', projectId);
  return rows.flatMap((r) => {
    const lead = leadOfBefore(r);
    if (!lead) return [];
    const check = r.finding_id ? checkOfBefore(db, r.finding_id) : null;
    return {
      lead_id: lead.id,
      checker: 'engine' as const,
      run_id: r.run_id,
      status: r.status === 'dismissed' ? ('dismissed' as const) : ('closed' as const),
      status_reason: r.note ?? KEPT_FROM_BEFORE,
      gate: lead.gate.type === 'held' ? { held: true, reason: lead.gate.reason } : { held: false, reason: null },
      verdict: check?.verdict?.verdict ?? null,
      waiting: null,
      finding_id: r.finding_id,
      read_only: true,
      received_at: r.raised_at,
      updated_at: r.updated_at,
      lead,
    };
  });
}

export interface LeadCountOfBefore {
  oracle: Oracle;
  /** The id of the rule, for a lead a written rule raised. */
  rule_id: string | null;
  dismissed: boolean;
  finding_id: string | null;
  received_at: string;
}

/** What the counts over leads read of the leads stored before (the cost card, the hits of a rule). */
export function leadCountsOfBefore(db: Db, projectId: string): LeadCountOfBefore[] {
  return all<{ layer: string | null; rule_id: string | null; status: string; finding_id: string | null; raised_at: string }>(
    db,
    `SELECT json_extract(lead_json, '$.oracle.layer') AS layer, json_extract(lead_json, '$.oracle.rule_id') AS rule_id,
       status, finding_id, raised_at FROM engine_leads WHERE project_id = ?`,
    projectId,
  ).map((r) => ({
    oracle: oracleOf(r.layer),
    rule_id: r.layer === 'ruleset' ? r.rule_id : null,
    dismissed: r.status === 'dismissed',
    finding_id: r.finding_id,
    received_at: r.raised_at,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// The verification of a finding

/** The fields of a report of before that are shown. */
const ReportOfBefore = z.object({
  verdict: z.string(),
  reason_code: z.string().nullish(),
  reason: z.string().nullish(),
  shortest_steps: z.array(ReproStep).default([]),
  full_path: z.array(z.object({ step: ReproStep })).nullish(),
  attempts: z
    .array(
      z.object({
        job_id: z.string(),
        index: z.number().int().nonnegative(),
        outcome: z.string(),
        strategy_kind: z.string().nullish(),
        reason_code: z.string().nullish(),
        reason: z.string().nullish(),
      }),
    )
    .default([]),
});
export type ReportOfBefore = z.infer<typeof ReportOfBefore>;

/** Why nobody could say, for a reason code of before: the replay left the path, the app was not up, or the evidence did not come. */
function whyUnknown(code: string | null | undefined, text: string | null | undefined): Unknown {
  const reason =
    code === 'path_broken' || code === 'wrong_screen' ? 'diverged' : code === 'app_unavailable' ? 'app_unhealthy' : 'evidence_missing';
  const detail = [code, text].filter(Boolean).join(': ');
  return unknown(reason, detail ? cut(detail, 500) : undefined);
}

/**
 * The verdict of today for a report of before. An attempt that reproduced is a violated one and one that did not is
 * a clear one, each as sure as a stored outcome is (1); an attempt that could not decide is unknown, with its reason.
 * The measurement of a violated attempt is named after the attempt: a report of before held its frames, no
 * measurement. A verdict its stored attempts do not carry is shown as could not check, with the verdict as stored.
 */
function verdictOfBefore(leadId: string, r: ReportOfBefore): Verdict | null {
  const attempts = r.attempts.map((a) => {
    const id = `before:${a.job_id}:${a.index}`;
    const judgement =
      a.outcome === 'reproduced'
        ? { result: 'violated', measurement: { type: 'measurement', measurement_id: id }, confidence: 1, reason_code: 'reproduced' }
        : a.outcome === 'not_reproduced'
          ? { result: 'clear', confidence: 1 }
          : { result: 'unknown', ...whyUnknown(a.reason_code, a.reason) };
    return { attempt_id: id, strategy: cut(a.strategy_kind || 'stored', 64), judgement };
  });
  const type = (['reproduced', 'flaky', 'not_reproduced'] as const).find((t) => t === r.verdict);
  const as = (verdict: Result | { type: string }) => Verdict.safeParse({ lead_id: leadId, verdict, attempts });
  const direct = type ? as({ type }) : null;
  if (direct?.success) return direct.data;
  const why = type
    ? unknown('evidence_missing', `stored as ${type}, without the attempts that carry it`)
    : whyUnknown(r.reason_code, r.reason ?? r.verdict);
  const could = as({ type: 'could_not_check', reason: why });
  return could.success ? could.data : null;
}

const reportOfBefore = (json: string | null): ReportOfBefore | null => {
  const r = ReportOfBefore.safeParse(parsed(json));
  return r.success ? r.data : null;
};

/** The one check a finding verified before has: judged when its report is stored, else stopped where it was. */
function checkOfBefore(db: Db, findingId: string): FindingCheck | null {
  const r = one<RowOf<'engine_verifications'>>(db, 'SELECT * FROM engine_verifications WHERE finding_id = ?', findingId);
  if (!r) return null;
  const lead = one<{ lead_id: string }>(db, 'SELECT lead_id FROM engine_leads WHERE finding_id = ? ORDER BY raised_at, lead_id', findingId);
  // A finding of an agent was verified without a lead: its check is named after the finding.
  const stored = LeadId.safeParse(lead?.lead_id);
  const leadId = stored.success ? stored.data : LeadId.parse(`before:${findingId}`);
  const report = reportOfBefore(r.report_json);
  const verdict = report ? verdictOfBefore(leadId, report) : null;
  const strategies = [...new Set((verdict?.attempts ?? []).map((a) => a.strategy))];
  return {
    lead_id: leadId,
    state: verdict ? 'judged' : 'stopped',
    waiting: null,
    strategies,
    verdict,
    requested_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** The verification of a finding verified before, as the API shows it; null when it has none stored. */
export function verificationOfBefore(db: Db, findingId: string): FindingVerification | null {
  const check = checkOfBefore(db, findingId);
  return check ? { finding_id: findingId, checks: [check], read_only: true } : null;
}

const sameSteps = (x: readonly ReproStep[], y: readonly ReproStep[]) =>
  x.length === y.length && x.every((s, i) => s.instruction === y[i]?.instruction && !!s.trigger === !!y[i]?.trigger);

/** The report stored for a finding verified before, as every view shows it (the page, the issue, the PDF); null when it has none. */
export function reportViewOfBefore(db: Db, f: Finding): VerificationReport | null {
  const r = one<Pick<RowOf<'engine_verifications'>, 'report_json'>>(
    db,
    'SELECT report_json FROM engine_verifications WHERE finding_id = ?',
    f.id,
  );
  const report = reportOfBefore(r?.report_json ?? null);
  return report ? reportView(f, report) : null;
}

/**
 * What every view shows of a finding verified before: the attempts of the round that decided, and the shortest
 * steps that reproduce (the full recorded path for reference). Without shortest steps, or with a verified analysis
 * that is no longer, the finding's own reading.
 */
export function reportView(f: Finding, r: ReportOfBefore): VerificationReport {
  const base = verificationReport(f);
  const jobs = new Set(r.attempts.map((a) => a.job_id));
  const attempts = jobs.size ? f.repro_attempts.filter((a) => jobs.has(a.job_id) && a.outcome !== null) : base.attempts;
  const shortest = r.shortest_steps;
  const full = r.full_path?.map((s) => s.step) ?? [];
  // A verified analysis (a user asked to minimise it) wins when it is no longer than the stored shortest steps.
  const analysed = base.short && (!shortest.length || base.path.length <= shortest.length);
  return {
    ...base,
    attempts,
    reproduced: attempts.filter((a) => a.outcome === 'reproduced').length,
    ...(shortest.length && !analysed
      ? {
          path: shortest,
          short: true,
          recorded: null,
          fullPath: full.length && !sameSteps(full, shortest) ? full : base.fullPath,
        }
      : {}),
  };
}
