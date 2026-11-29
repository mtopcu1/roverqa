// The usage summary reads a bounded number of rows: SQL groups usage rows, steps and findings by bucket before
// they reach JS, through indexes, so a busy week costs the same rows as a quiet one. The numbers stay those of the
// shared summarizeUsage over the raw rows.
import { type Finding, summarizeUsage, type UsageRecord, type UsageSummaryRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { all, type RowOf, upsert } from '../src/store/rows.js';
import { testControl } from './helpers/control.js';
import { countSql } from './helpers/sql-count.js';

const P = 'prj_taskboard';
const OTHER = 'prj_othersum';
const FROM = '2026-11-20T00:00:00.000Z';
const TO = '2026-11-24T00:00:00.000Z';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

const HOUR = 3_600_000;
const at = (i: number) => new Date(Date.parse(FROM) - 6 * HOUR + ((i * 7_919_000) % (110 * HOUR))).toISOString();

function seed(n: number) {
  t = testControl();
  const { ctl } = t;
  ctl.store.putProject({ ...ctl.store.projects()[0]!, id: OTHER, name: 'Other' });
  ctl.db.pragma('foreign_keys = OFF');
  const sources: UsageRecord['source'][] = ['brain', 'vision', 'embedder'];
  const personas = [null, 'per_explorer', 'per_tester'];
  const records: UsageRecord[] = [];
  for (let i = 0; i < n; i++)
    records.push({
      id: `usg_sum${String(i).padStart(7, '0')}`,
      project_id: i % 4 ? P : OTHER,
      at: at(i),
      source: sources[i % 3]!,
      purpose: 'describe',
      model: 'test',
      agent_id: null,
      job_id: null,
      session_id: null,
      persona_id: personas[(i % 5) % 3] ?? null,
      step_id: null,
      vision_endpoint_id: null,
      input_tokens: 100 + (i % 7),
      output_tokens: 10 + (i % 3),
      cache_read_tokens: i % 11,
      cache_write_tokens: 0,
      image_count: 1,
      duration_ms: 5,
      cost_usd: i % 2 ? null : 0.0013 * (i % 9),
    });
  ctl.usage.ingest(records);
  // Paid health-check calls: no project, counted per bucket.
  for (let i = 0; i < n / 20; i++)
    upsert(ctl.db, 'usage_records', { ...records[i * 20]!, id: `usg_hc${i}`, project_id: null, purpose: 'health_check', persona_id: null });
  const step = ctl.db.prepare(
    `INSERT INTO steps (id, project_id, job_id, session_id, seq, tool, started_at, ended_at, timings_json, substeps_json,
       screenshot_after_json, observation_ids_json, screen_at_capture_json, result_status, result_json, vision_tokens_json)
     VALUES (?, ?, 'job_x', 'ses_x', ?, 'tap', ?, ?, '{}', '[]', '{}', '[]', '{}', 'ok', '{}', '{}')`,
  );
  // A finding row with every required column filled; only status and reported_at matter here.
  const cols = (ctl.db.pragma('table_info(findings)') as { name: string; notnull: number; dflt_value: unknown }[]).filter(
    (c) => c.notnull && c.dflt_value === null,
  );
  const fill: Record<string, unknown> = { kind: 'bug', severity: 'S3', symptom_check: '{}', evidence_json: '{}' };
  const finding = (id: string, project: string, status: string, reportedAt: string) =>
    ctl.db
      .prepare(`INSERT INTO findings (${cols.map((c) => c.name).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(
        ...cols.map((c) =>
          c.name === 'id'
            ? id
            : c.name === 'project_id'
              ? project
              : c.name === 'status'
                ? status
                : /_at$/.test(c.name)
                  ? reportedAt
                  : (fill[c.name] ?? ''),
        ),
      );
  const statuses: Finding['status'][] = ['suspect', 'confirmed', 'filed', 'duplicate', 'rejected'];
  ctl.db.transaction(() => {
    for (let i = 0; i < n; i++) step.run(`stp_sum${i}`, i % 4 ? P : OTHER, i, at(i * 3), at(i * 3));
    for (let i = 0; i < n / 10; i++) finding(`fnd_sum${i}`, i % 4 ? P : OTHER, statuses[i % 5]!, at(i * 5));
  })();
  return ctl;
}

/** The summary from every raw row in the window, as control computed it before. */
function reference(ctl: ReturnType<typeof seed>, q: { bucket: 'hour' | 'day'; project_id?: string }) {
  const proj = q.project_id ? ' AND project_id = ?' : '';
  const args = q.project_id ? [FROM, TO, q.project_id] : [FROM, TO];
  return summarizeUsage({
    records: all<RowOf<'usage_records'>>(ctl.db, `SELECT * FROM usage_records WHERE at >= ? AND at < ?${proj}`, ...args).map(
      (r): UsageSummaryRecord => ({
        at: r.at,
        source: r.source as UsageRecord['source'],
        persona_id: r.persona_id,
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        cache_read_tokens: r.cache_read_tokens,
        cost_usd: r.cost_usd,
        health_calls: r.purpose === 'health_check' ? 1 : 0,
      }),
    ),
    stepsAt: all<{ started_at: string }>(
      ctl.db,
      `SELECT started_at FROM steps WHERE started_at >= ? AND started_at < ?${proj}`,
      ...args,
    ).map((s) => s.started_at),
    findings: all<Pick<Finding, 'status' | 'reported_at'>>(
      ctl.db,
      `SELECT status, reported_at FROM findings WHERE reported_at >= ? AND reported_at < ?${proj}`,
      ...args,
    ),
    limits: [],
    personas: ctl.store.projects().flatMap((p) => p.personas),
    from: FROM,
    to: TO,
    bucket: q.bucket,
    capPct: ctl.settings.get().usage_caps.pause_fleet_seven_day_pct,
  });
}

/** The sample project and OTHER. */
const PROJECTS = 2;
const QUERIES = [{ bucket: 'day' as const }, { bucket: 'hour' as const }, { bucket: 'day' as const, project_id: P }];

describe('usage summary at scale', () => {
  it('returns what summarizeUsage computes over the raw rows', () => {
    const ctl = seed(3000);
    for (const q of QUERIES) {
      const got = ctl.usage.summary({ from: FROM, to: TO, ...q });
      expect(got).toEqual(reference(ctl, q));
      expect(got.buckets.some((b) => b.steps > 0 && b.cost_usd > 0 && b.brain_cache_read_tokens > 0)).toBe(true);
      // Health calls belong to no project.
      expect(got.buckets.some((b) => b.health_calls > 0)).toBe(!q.project_id);
    }
  });

  it('reads at most one row per hour and group, however many usage rows and steps', () => {
    // One row per hour (96) × 3 sources × 3 personas, one per hour of steps, one per finding status, the projects.
    const bound = 96 * 9 + 96 + 5 + PROJECTS;
    for (const n of [3000, 12000]) {
      const ctl = seed(n);
      for (const q of QUERIES)
        expect(countSql(ctl.db, () => ctl.usage.summary({ from: FROM, to: TO, ...q })).rows).toBeLessThanOrEqual(bound);
      t.close();
    }
    t = testControl();
  });

  it('every summary statement walks an index: no table scan, and usage rows and steps without a sort', () => {
    const ctl = seed(50);
    for (const q of QUERIES) {
      const { statements } = countSql(ctl.db, () => ctl.usage.summary({ from: FROM, to: TO, ...q }));
      for (const sql of statements.filter((s) => /FROM (usage_records|steps|findings)\b/.test(s))) {
        const params = sql
          .split('?')
          .slice(1)
          .map(() => null);
        const plan = (ctl.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((p) => p.detail).join('; ');
        expect(plan, sql).not.toMatch(/SCAN (usage_records|steps|findings)\b/);
        if (!sql.includes('FROM findings')) expect(plan, sql).not.toMatch(/TEMP B-TREE/);
      }
    }
  });
});
