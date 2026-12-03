// The one suite every checker adapter must pass (I19). Both checkers answer with the same records, so a caller behind
// the seam never needs to know which one it asked:
// - every answer is a `Known` of the shared record, and the record parses with the shared schema (I1: no null in it);
// - a checker that cannot answer says unknown with a reason: never an empty list, a made-up plan or a verdict (I2);
// - a verdict is supported by its attempt judgements, and an unknown judgement counts for neither side (I13: the
//   shared Verdict schema checks the counts);
// - leads carry the checker's own defect key, the same key for the same defect (I18: nobody else derives one).
//
// Use: `checkerContract('engine', async () => ({ adapter, projectId, leadId, breakIt, close }))`.
import {
  type JobId,
  type Known,
  keyProblems,
  LeadPageV2,
  MapSnapshotV2,
  Targets,
  Unknown,
  Verdict,
  VerdictAnswer,
  VerifyPlanV2,
} from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { CheckerAdapter } from '../../src/checker/seam.js';

export interface CheckerUnderTest {
  adapter: CheckerAdapter;
  /** A project the checker holds at least one lead of. */
  projectId: string;
  /** A job of that project, for the targets question. */
  jobId: JobId;
  /** A lead of that project the checker can plan a check of. */
  leadId: string;
  /** A plan of that lead the checker has judged: its verdict is known. */
  judgedPlanId: string;
  /** Makes the checker unable to answer from now on (its service is gone). Missing: this checker has no such state. */
  breakIt?: () => void;
  close?: () => void;
}

/** Every `null` in a value, by path: a contract record has none (I1). */
export function nulls(value: unknown, path = ''): string[] {
  if (value === null) return [path || '(the value)'];
  if (Array.isArray(value)) return value.flatMap((v, i) => nulls(v, `${path}[${i}]`));
  if (typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => nulls(v, path ? `${path}.${k}` : k));
  return [];
}

function value<T>(answer: Known<T>): T {
  if (!answer.known) throw new Error(`the checker answered unknown (${answer.reason}): ${answer.detail ?? 'no detail'}`);
  return answer.value;
}

export function checkerContract(name: string, setup: () => Promise<CheckerUnderTest> | CheckerUnderTest): void {
  describe(`checker contract: ${name}`, () => {
    let c: CheckerUnderTest | null = null;
    const start = async () => {
      c = await setup();
      return c;
    };
    afterEach(() => {
      c?.close?.();
      c = null;
    });

    it('leads come as the shared lead record, each with its own defect key', async () => {
      const { adapter, projectId, leadId } = await start();
      const answer = await adapter.leads.page(projectId, null, 100);
      expect(nulls(answer)).toEqual([]);
      const page = LeadPageV2.parse(value(answer));
      expect(page.items.map((l) => l.id)).toContain(leadId);
      expect(keyProblems(page.items)).toEqual([]);
    });

    it('a page of leads is never longer than asked for, and the cursor goes on where the page ended', async () => {
      const { adapter, projectId } = await start();
      const all = value(await adapter.leads.page(projectId, null, 100)).items.map((l) => l.id);
      const first = value(await adapter.leads.page(projectId, null, 1));
      expect(first.items.map((l) => l.id)).toEqual(all.slice(0, 1));
      if (all.length > 1) {
        expect(first.next_cursor).toBeDefined();
        const second = value(await adapter.leads.page(projectId, first.next_cursor ?? null, 100));
        expect(second.items.map((l) => l.id)).toEqual(all.slice(1));
      }
    });

    it('the check of a lead is a plan for that lead, and its verdict names that lead', async () => {
      const { adapter, projectId, leadId } = await start();
      const planned = await adapter.leads.verify(projectId, leadId);
      expect(nulls(planned)).toEqual([]);
      const plan = VerifyPlanV2.parse(value(planned));
      expect(plan.lead_id).toBe(leadId);
      const answer = VerdictAnswer.parse(await adapter.leads.verdict(projectId, plan.plan_id));
      expect(nulls(answer)).toEqual([]);
      if (answer.known) expect(answer.value.lead_id).toBe(leadId);
      else expect(Unknown.safeParse(answer).success).toBe(true);
    });

    it('a judged plan has a verdict that its attempt judgements support, an unknown one counting for neither side', async () => {
      const { adapter, projectId, leadId, judgedPlanId } = await start();
      const answer = await adapter.leads.verdict(projectId, judgedPlanId);
      expect(nulls(answer)).toEqual([]);
      const judged = Verdict.parse(value(answer));
      expect(judged.lead_id).toBe(leadId);
      expect(judged.attempts.length).toBeGreaterThan(0);
    });

    it('a lead the checker does not hold gets no plan: the answer is unknown', async () => {
      const { adapter, projectId } = await start();
      const answer = await adapter.leads.verify(projectId, 'lead:nobody-raised-this');
      expect(answer.known).toBe(false);
      expect(Unknown.safeParse(answer).success).toBe(true);
    });

    it('targets are a known list of at most the limit, or unknown', async () => {
      const { adapter, projectId, jobId } = await start();
      const answer = Targets.parse(await adapter.targets.targets({ project_id: projectId, job_id: jobId, limit: 3 }));
      expect(nulls(answer)).toEqual([]);
      if (answer.known) expect(answer.value.length).toBeLessThanOrEqual(3);
    });

    it('the map is the shared snapshot: screens, their states and edges between states', async () => {
      const { adapter, projectId } = await start();
      const answer = await adapter.map.snapshot(projectId);
      expect(nulls(answer)).toEqual([]);
      if (answer.known) MapSnapshotV2.parse(answer.value);
      else expect(Unknown.safeParse(answer).success).toBe(true);
    });

    it('a checker that cannot answer says unknown to every question: no empty list, no plan, no verdict', async () => {
      const u = await start();
      if (!u.breakIt) return;
      const planned = await u.adapter.leads.verify(u.projectId, u.leadId);
      u.breakIt();
      const answers: Known<unknown>[] = [
        await u.adapter.leads.page(u.projectId, null, 100),
        await u.adapter.leads.verify(u.projectId, u.leadId),
        await u.adapter.leads.verdict(u.projectId, value(planned).plan_id),
        await u.adapter.targets.targets({ project_id: u.projectId, job_id: u.jobId, limit: 3 }),
        await u.adapter.map.snapshot(u.projectId),
      ];
      for (const answer of answers) {
        expect(answer.known).toBe(false);
        expect(Unknown.safeParse(answer).success).toBe(true);
      }
    });
  });
}
