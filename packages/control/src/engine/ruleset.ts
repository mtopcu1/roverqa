// Each project's ruleset (Settings → Ruleset; docs/reference/engine-contract.md#ruleset). Control keeps what a user
// chose (shipped rules on or off, the project's own rules, the intuition judge) and sends the whole set to an engine
// with the `ruleset` capability:
// - on every save, with the next version;
// - again after a failed send, every RETRY_MS doubling up to RETRY_MAX_MS (`sync`, a periodic task);
// - again when another engine build answers the hello, since it may not have kept them.
// Without the capability the settings stay `pending` with the reason and are sent once the engine offers it.
//
// The view lists the engine's shipped rules as it serves them (cached SHIPPED_TTL_MS), each with its switch and its
// stats: hits, confirmed and false alarms from the leads a rule raised and the findings they became.
import {
  errorMessage,
  type Logger,
  type ProjectRuleset,
  RULE_GROUPS,
  RULE_TEST_MAX_SESSIONS,
  type RuleStats,
  RulesetChoices,
  RulesetSettings,
  RulesetSync,
  ruleStats,
  type ShippedRule,
  type TestRuleResponse,
  type UpdateRulesetRequest,
  type UserRule,
} from '@roverqa/shared';
import type { z } from 'zod';
import type { Db } from '../db/migrate.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { badRequest, ControlError, conflict } from '../util/errors.js';
import { EngineCallError, type EngineClient } from './client.js';
import { leadCountsOfBefore } from './stored-before.js';

/** A failed send is tried again after this, doubling per try up to RETRY_MAX_MS. */
export const RETRY_MS = 30_000;
export const RETRY_MAX_MS = 60 * 60_000;
/** How long the engine's list of shipped rules is reused before it is asked again. */
export const SHIPPED_TTL_MS = 60_000;

/** Finding statuses that count a hit as confirmed, and as a false alarm (a dismissed lead is one too). */
export const CONFIRMED_STATUSES = ['reproduced', 'confirmed', 'filed', 'finished'] as const;
export const FALSE_ALARM_STATUSES = ['not_reproduced', 'rejected', 'dropped'] as const;

type Choices = z.infer<typeof RulesetChoices>;
type Row = RowOf<'project_rulesets'>;
type Engine = Pick<EngineClient, 'enabled' | 'agreed' | 'hello' | 'serves' | 'shippedRules' | 'putRulesetSettings' | 'testRule'>;

const NO_ENGINE = 'No engine is enabled: the shipped rules and rule trials come from the engine';
const NO_CAPABILITY = "The engine doesn't take ruleset settings yet (no ruleset capability): they are sent once it does";

export class ProjectRulesets {
  private readonly shipped = new Map<string, { at: number; rules: ShippedRule[] }>();
  private syncing: Promise<number> | null = null;

  constructor(
    private readonly db: Db,
    private readonly engine: Engine,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

  /** The project's ruleset as the dashboard shows it. */
  async view(projectId: string): Promise<ProjectRuleset> {
    await this.agree();
    const row = this.row(projectId);
    const choices = row ? this.choices(row) : RulesetChoices.parse({});
    const stats = this.stats(projectId);
    const statsOf = (id: string): RuleStats => stats.get(id) ?? ruleStats(0, 0, 0);
    const { rules, error } = await this.shippedRules(projectId);
    const off = new Set(choices.disabled_rules);
    const on = new Set(choices.enabled_rules);
    const test = this.testUnavailable(projectId);
    return {
      project_id: projectId,
      version: row?.version ?? 0,
      updated_at: row?.updated_at ?? null,
      shipped: rules.map((r) => ({ ...r, enabled: on.has(r.id) || (!off.has(r.id) && r.enabled_by_default), stats: statsOf(r.id) })),
      shipped_error: error,
      disabled_rules: choices.disabled_rules,
      enabled_rules: choices.enabled_rules,
      user_rules: choices.user_rules.map((rule) => ({ rule, stats: statsOf(rule.id) })),
      intuition: choices.intuition,
      sync: this.syncView(row),
      can_test: test === null,
      test_unavailable: test,
    };
  }

  /** Saves the whole set over `base_version` (409 when it isn't the current one) and sends it to the engine. */
  async save(projectId: string, req: UpdateRulesetRequest): Promise<ProjectRuleset> {
    const { base_version, ...rest } = req;
    const choices = RulesetChoices.parse(rest);
    const now = this.now();
    const version = this.db.transaction(() => {
      const current = this.row(projectId)?.version ?? 0;
      if (base_version !== current)
        throw conflict(`the ruleset changed since you opened it (now version ${current}): reload and make the change again`, {
          version: current,
        });
      this.db
        .prepare(
          `INSERT INTO project_rulesets (project_id, version, choices_json, updated_at, sync_state, sync_attempts)
           VALUES (?, ?, ?, ?, 'pending', 0)
           ON CONFLICT (project_id) DO UPDATE SET version = excluded.version, choices_json = excluded.choices_json,
             updated_at = excluded.updated_at, sync_state = 'pending', sync_attempts = 0, sync_error = NULL`,
        )
        .run(projectId, current + 1, JSON.stringify(choices), now);
      return current + 1;
    })();
    this.log('info', 'ruleset saved', { project_id: projectId, version, user_rules: choices.user_rules.length });
    await this.send(projectId);
    return this.view(projectId);
  }

  /**
   * Sends every project's settings the engine doesn't have yet whose wait is over, and all of them again when another
   * engine build answers. One sync at a time. Returns how many the engine took.
   */
  sync(): Promise<number> {
    this.syncing ??= this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  /** Tries `rule` on the sessions of the project's last run that had any. Nothing is saved. */
  async test(projectId: string, rule: UserRule): Promise<TestRuleResponse> {
    await this.agree();
    const why = this.testUnavailable(projectId);
    if (why) throw new ControlError('unavailable', why);
    const runId = this.lastRunWithSessions(projectId);
    if (!runId) throw new ControlError('unavailable', 'No run with sessions yet: start a run, then try the rule on it');
    const sessions = all<{ id: string }>(
      this.db,
      'SELECT s.id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.run_id = ? ORDER BY s.started_at, s.id LIMIT ?',
      runId,
      RULE_TEST_MAX_SESSIONS,
    ).map((s) => s.id);
    try {
      const result = await this.engine.testRule({ project_id: projectId, rule, session_ids: sessions });
      return { run_id: runId, result };
    } catch (e) {
      if (e instanceof EngineCallError && e.code === 'bad_request') throw badRequest(`the engine refused the rule: ${e.message}`);
      throw new ControlError('unavailable', `the engine could not try the rule: ${errorMessage(e)}`);
    }
  }

  private async doSync(): Promise<number> {
    if (!this.engine.enabled) return 0;
    await this.agree();
    if (!this.engine.serves('ruleset')) return 0;
    const build = this.engine.agreed?.engine_version ?? null;
    // Another engine build may not have kept them: send them again.
    if (build)
      this.db
        .prepare(
          "UPDATE project_rulesets SET sync_state = 'pending', sync_attempts = 0 WHERE sync_state = 'synced' AND synced_build IS NOT ?",
        )
        .run(build);
    const now = this.clock.now().getTime();
    let sent = 0;
    for (const row of all<Row>(this.db, "SELECT * FROM project_rulesets WHERE sync_state != 'synced' ORDER BY updated_at, project_id")) {
      const wait = Math.min(RETRY_MS * 2 ** Math.max(0, row.sync_attempts - 1), RETRY_MAX_MS);
      if (row.sync_state === 'failed' && row.sync_tried_at && now - Date.parse(row.sync_tried_at) < wait) continue;
      if (await this.send(row.project_id)) sent++;
    }
    return sent;
  }

  /** Sends the project's settings now. True when the engine holds this version (or a newer one). */
  private async send(projectId: string): Promise<boolean> {
    const row = this.row(projectId);
    if (!row || !this.engine.enabled) return false;
    await this.agree();
    if (!this.engine.serves('ruleset')) {
      this.db
        .prepare('UPDATE project_rulesets SET sync_error = ? WHERE project_id = ? AND sync_state != ?')
        .run(NO_CAPABILITY, projectId, 'synced');
      return false;
    }
    const settings = RulesetSettings.parse({
      ...this.choices(row),
      project_id: projectId,
      version: row.version,
      updated_at: row.updated_at,
    });
    const tried = this.now();
    try {
      const ack = await this.engine.putRulesetSettings(settings);
      const build = this.engine.agreed?.engine_version ?? null;
      // Only if nothing newer was saved meanwhile: a newer version is sent on its own.
      this.db
        .prepare(
          `UPDATE project_rulesets SET sync_state = 'synced', engine_version = ?, sync_attempts = sync_attempts + 1,
             sync_error = NULL, sync_tried_at = ?, synced_build = ? WHERE project_id = ? AND version <= ?`,
        )
        .run(ack.version, tried, build, projectId, ack.version);
      return ack.version >= row.version;
    } catch (e) {
      const error = errorMessage(e);
      if (row.sync_error !== error) this.log('warn', 'the engine did not take the ruleset settings', { project_id: projectId, error });
      this.db
        .prepare(
          `UPDATE project_rulesets SET sync_state = 'failed', sync_attempts = sync_attempts + 1, sync_error = ?, sync_tried_at = ?
           WHERE project_id = ? AND version = ?`,
        )
        .run(error, tried, projectId, row.version);
      return false;
    }
  }

  /**
   * Per rule id: hits, confirmed and false alarms of the leads a rule raised. For a lead as sent the rule is the
   * expectation it names; the leads stored before count with them (stored-before.ts).
   */
  private stats(projectId: string): Map<string, RuleStats> {
    const sent = all<{ rule_id: string | null; status: string; finding_id: string | null }>(
      this.db,
      `SELECT json_extract(lead_json, '$.expectation.id') AS rule_id, status, finding_id FROM leads
        WHERE project_id = ? AND json_extract(lead_json, '$.oracle') = 'rule'`,
      projectId,
    ).map((l) => ({ rule_id: l.rule_id, dismissed: l.status === 'dismissed', finding_id: l.finding_id }));
    const status = new Map(
      all<{ id: string; status: string }>(this.db, 'SELECT id, status FROM findings WHERE project_id = ?', projectId).map((f) => [
        f.id,
        f.status,
      ]),
    );
    const is = (statuses: readonly string[], findingId: string | null) => statuses.includes(status.get(findingId ?? '') ?? '');
    const counts = new Map<string, { hits: number; confirmed: number; false_alarms: number }>();
    for (const l of [...sent, ...leadCountsOfBefore(this.db, projectId)]) {
      if (!l.rule_id) continue;
      const c = counts.get(l.rule_id) ?? { hits: 0, confirmed: 0, false_alarms: 0 };
      c.hits++;
      if (is(CONFIRMED_STATUSES, l.finding_id)) c.confirmed++;
      if (l.dismissed || is(FALSE_ALARM_STATUSES, l.finding_id)) c.false_alarms++;
      counts.set(l.rule_id, c);
    }
    return new Map([...counts].map(([id, c]) => [id, ruleStats(c.hits, c.confirmed, c.false_alarms)]));
  }

  /** The engine's shipped rules in group order, or why there are none. */
  private async shippedRules(projectId: string): Promise<{ rules: ShippedRule[]; error: string | null }> {
    if (!this.engine.enabled) return { rules: [], error: NO_ENGINE };
    if (!this.engine.serves('ruleset')) return { rules: [], error: "The engine doesn't list its rules yet (no ruleset capability)" };
    const now = this.clock.now().getTime();
    const cached = this.shipped.get(projectId);
    if (cached && now - cached.at < SHIPPED_TTL_MS) return { rules: cached.rules, error: null };
    try {
      const order = new Map<string, number>(RULE_GROUPS.map((g, i) => [g, i]));
      const rank = (g: string) => order.get(g) ?? RULE_GROUPS.length;
      // Stable: within a group, the engine's order.
      const rules = [...(await this.engine.shippedRules(projectId)).rules].sort((a, b) => rank(a.group) - rank(b.group));
      this.shipped.set(projectId, { at: now, rules });
      return { rules, error: null };
    } catch (e) {
      return { rules: [], error: `The engine could not list its rules: ${errorMessage(e)}` };
    }
  }

  private syncView(row: Row | undefined): RulesetSync {
    const base = {
      engine_version: row?.engine_version ?? null,
      attempts: row?.sync_attempts ?? 0,
      error: row?.sync_error ?? null,
      last_tried_at: row?.sync_tried_at ?? null,
    };
    if (!this.engine.enabled) return { ...base, state: 'no_engine', error: null };
    // Never saved: the engine's defaults are the project's settings.
    if (!row) return { ...base, state: 'synced' };
    return { ...base, state: RulesetSync.shape.state.parse(row.sync_state) };
  }

  private testUnavailable(projectId: string): string | null {
    if (!this.engine.enabled) return NO_ENGINE;
    if (!this.engine.serves('ruleset')) return "The engine doesn't try rules yet (no ruleset capability)";
    if (!this.lastRunWithSessions(projectId)) return 'No run with sessions yet: start a run, then try the rule on it';
    return null;
  }

  private lastRunWithSessions(projectId: string): string | null {
    return (
      one<{ id: string }>(
        this.db,
        `SELECT r.id FROM runs r WHERE r.project_id = ?
           AND EXISTS (SELECT 1 FROM jobs j JOIN sessions s ON s.job_id = j.id WHERE j.run_id = r.id)
         ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
        projectId,
      )?.id ?? null
    );
  }

  /** Agree with the engine first, so `serves` reads what it offers. */
  private async agree(): Promise<void> {
    if (this.engine.enabled && !this.engine.agreed) await this.engine.hello().catch(() => {});
  }

  private row(projectId: string): Row | undefined {
    return one<Row>(this.db, 'SELECT * FROM project_rulesets WHERE project_id = ?', projectId);
  }

  private choices(row: Row): Choices {
    return RulesetChoices.parse(JSON.parse(row.choices_json));
  }

  private now(): string {
    return this.clock.now().toISOString();
  }
}
