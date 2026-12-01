// Settings › Ruleset: per project, the engine's shipped rules (a switch each, with hits, confirmed and the false-alarm
// rate), the project's own rules built from blocks (where, what, limit) and tried on the last run, and the intuition
// judge with "How this app should behave". Every change saves the whole set with the version it started from, so a
// change made elsewhere meanwhile is refused (409) instead of undone.
import {
  COUNT_OPS,
  MAX_USER_RULES,
  type ProjectRuleset,
  type RuleStats,
  type Screen,
  type TestRuleResponse,
  type UserRule,
  type UserRuleView,
} from '@roverqa/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { Toggle } from '../../components/Toggle.js';
import { Badge, BlobImg, Empty, ErrorNote, Loading } from '../../components/ui.js';
import { ApiRequestError } from '../../data/api.js';
import { screenLabel } from '../../data/derive.js';
import { relTime } from '../../data/format.js';
import { qk, useApi, useM, useNow, useProjectId, useQ } from '../../data/hooks.js';
import {
  type Choices,
  choicesOf,
  describeRule,
  draftOf,
  emptyDraft,
  groupShipped,
  OP_LABEL,
  RULE_KINDS,
  type RuleDraft,
  ratePct,
  ruleOf,
  switchShipped,
} from '../../data/ruleset-view.js';
import { Field, SaveRow, Section, SettingsPage, useDraft } from './common.js';
import { NoProject } from './Project.js';

export function RulesetSection() {
  const projectId = useProjectId();
  const q = useQ('getProjectRuleset', projectId ? { params: { project_id: projectId } } : null);
  return (
    <SettingsPage
      section="ruleset"
      sub="What the engine checks on every action: its shipped rules, your own rules and the intuition judge."
    >
      {!q.data && (q.error ? <ErrorNote error={q.error} /> : q.isLoading ? <Loading /> : <NoProject />)}
      {q.data && <Ruleset view={q.data} reload={() => q.refetch()} />}
    </SettingsPage>
  );
}

/** One save path for every change: the whole set with `base_version`; the answer replaces the page's copy at once. */
function useSave(view: ProjectRuleset) {
  const qc = useQueryClient();
  const m = useM('updateProjectRuleset');
  const params = { project_id: view.project_id };
  const save = (next: Choices, onDone?: () => void) => {
    if (m.isPending) return;
    m.mutate(
      { params, body: { base_version: view.version, ...next } },
      {
        onSuccess: (fresh) => {
          qc.setQueryData(qk('getProjectRuleset', { params }), fresh);
          onDone?.();
        },
      },
    );
  };
  return { save, m };
}

function Ruleset({ view, reload }: { view: ProjectRuleset; reload: () => void }) {
  const { save, m } = useSave(view);
  const choices = choicesOf(view);
  const conflict = m.error instanceof ApiRequestError && m.error.status === 409;
  return (
    <>
      <SyncNote view={view} />
      {conflict && (
        <div className="notice warn ruleset-conflict" role="alert" data-testid="ruleset-conflict">
          <span>
            <strong>Changed elsewhere.</strong> Someone saved this ruleset after you opened it. Reload to see their change, then make yours
            again.
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              m.reset();
              reload();
            }}
          >
            Reload
          </button>
        </div>
      )}
      {!conflict && <ErrorNote error={m.error} />}
      <ShippedRules view={view} busy={m.isPending} onSwitch={(rule, on) => save(switchShipped(choices, rule, on))} />
      <OwnRules view={view} busy={m.isPending} save={(user_rules, done) => save({ ...choices, user_rules }, done)} />
      <Intuition
        view={view}
        pending={m.isPending}
        saved={m.isSuccess}
        error={null}
        onSave={(intuition) => save({ ...choices, intuition })}
      />
    </>
  );
}

/** Whether the engine has the saved version: sent, waiting, failed (with why and when it tries again), or no engine. */
function SyncNote({ view }: { view: ProjectRuleset }) {
  const now = useNow();
  const s = view.sync;
  if (view.version === 0 && s.state === 'synced') return null;
  const when = s.last_tried_at ? `, last tried ${relTime(s.last_tried_at, now)}` : '';
  const [tone, text] =
    s.state === 'synced'
      ? (['ok', `The engine has version ${view.version}.`] as const)
      : s.state === 'pending'
        ? (['warn', `Waiting to send version ${view.version} to the engine${s.error ? `: ${s.error}` : '.'}`] as const)
        : s.state === 'failed'
          ? ([
              'danger',
              `Not sent yet, tried ${s.attempts} ${s.attempts === 1 ? 'time' : 'times'}${when}: ${s.error ?? 'unknown error'}. Rover tries again on its own.`,
            ] as const)
          : (['warn', 'No engine is enabled. These settings are kept and sent once one is.'] as const);
  return (
    <div className={`notice ${tone}`} role="status" data-testid="ruleset-sync">
      {text}
    </div>
  );
}

// --- shipped rules

function ShippedRules({
  view,
  busy,
  onSwitch,
}: {
  view: ProjectRuleset;
  busy: boolean;
  onSwitch: (rule: ProjectRuleset['shipped'][number], on: boolean) => void;
}) {
  const on = view.shipped.filter((r) => r.enabled).length;
  return (
    <Section
      title="Shipped rules"
      right={view.shipped.length > 0 && <span className="meta">{`${on} of ${view.shipped.length} on`}</span>}
      testId="ruleset-shipped"
    >
      <p className="section-note">Checks the engine runs on every action. Only the switch is yours; noisy rules raise many false alarms.</p>
      {view.shipped_error && <div className="notice warn">{view.shipped_error}</div>}
      {groupShipped(view.shipped).map((g) => (
        <div key={g.group} className="rule-group">
          <h3 className="sub-head">{g.label}</h3>
          <ul className="rule-list">
            {g.rules.map((r) => (
              <li key={r.id} className={`rule-row${r.enabled ? '' : ' off'}`} data-testid={`rule-${r.id}`}>
                <Toggle on={r.enabled} busy={busy} label={r.name} onChange={(v) => onSwitch(r, v)} />
                <div className="rule-text">
                  <span className="rule-name">{r.name}</span>
                  <span className="meta">{r.description}</span>
                </div>
                <Stats stats={r.stats} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Section>
  );
}

/** Hits and confirmed, with the false-alarm rate as a bar; "Noisy" at half or more. */
function Stats({ stats }: { stats: RuleStats }) {
  const pct = ratePct(stats.false_alarm_rate);
  return (
    <div className="rule-stats" data-testid="rule-stats">
      <span className="meta">
        {stats.hits} {stats.hits === 1 ? 'hit' : 'hits'} · {stats.confirmed} confirmed
      </span>
      {pct == null ? (
        <span className="meta muted">{stats.hits ? 'Not judged yet' : 'No hits yet'}</span>
      ) : (
        <span className="rate">
          <span className={`rate-bar${stats.noisy ? ' noisy' : ''}`} aria-hidden="true">
            <span style={{ width: `${pct}%` }} />
          </span>
          <span className="meta">{pct}% false alarms</span>
          {stats.noisy && <Badge tone="warn">Noisy</Badge>}
        </span>
      )}
    </div>
  );
}

// --- own rules

function OwnRules({ view, busy, save }: { view: ProjectRuleset; busy: boolean; save: (rules: UserRule[], onDone?: () => void) => void }) {
  const [editing, setEditing] = useState<RuleDraft | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const rules = view.user_rules.map((u) => u.rule);
  const map = useQ('getMap', { params: { project_id: view.project_id } });
  const screens = map.data?.screens ?? [];
  const screenName = (id: string) => {
    const s = screens.find((x) => x.id === id);
    return s ? screenLabel(s).full : id;
  };
  const full = rules.length >= MAX_USER_RULES;
  const put = (rule: UserRule) => {
    const i = rules.findIndex((r) => r.id === rule.id);
    save(i < 0 ? [...rules, rule] : rules.map((r, j) => (j === i ? rule : r)), () => setEditing(null));
  };
  return (
    <Section
      title="Your rules"
      right={
        !editing && (
          <button
            type="button"
            className="btn sm"
            aria-disabled={full || undefined}
            title={full ? `At most ${MAX_USER_RULES} rules` : undefined}
            onClick={() => !full && setEditing(emptyDraft())}
          >
            + Add rule
          </button>
        )
      }
      testId="ruleset-own"
    >
      {editing && (
        <RuleForm
          draft={editing}
          onChange={setEditing}
          view={view}
          screens={screens}
          taken={rules.map((r) => r.id).filter((id) => id !== editing.id)}
          busy={busy}
          onSave={put}
          onCancel={() => setEditing(null)}
        />
      )}
      {view.user_rules.length === 0 && !editing && <Empty>No rules of your own yet. Add one to check something only this app needs.</Empty>}
      {view.user_rules.length > 0 && (
        <ul className="rule-list">
          {view.user_rules.map((u) => (
            <OwnRuleRow
              key={u.rule.id}
              u={u}
              busy={busy}
              summary={describeRule(u.rule, screenName)}
              deleting={deleting === u.rule.id}
              onSwitch={(enabled) => save(rules.map((r) => (r.id === u.rule.id ? { ...r, enabled } : r)))}
              onEdit={() => setEditing(draftOf(u.rule))}
              onDelete={() => setDeleting(u.rule.id)}
              onCancelDelete={() => setDeleting(null)}
              onConfirmDelete={() =>
                save(
                  rules.filter((r) => r.id !== u.rule.id),
                  () => setDeleting(null),
                )
              }
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function OwnRuleRow({
  u,
  busy,
  summary,
  deleting,
  onSwitch,
  onEdit,
  onDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  u: UserRuleView;
  busy: boolean;
  summary: string;
  deleting: boolean;
  onSwitch: (on: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  return (
    <li className={`rule-row own${u.rule.enabled ? '' : ' off'}`} data-testid={`rule-${u.rule.id}`}>
      <Toggle on={u.rule.enabled} busy={busy} label={u.rule.name} onChange={onSwitch} />
      <div className="rule-text">
        <span className="rule-name">{u.rule.name}</span>
        <span className="meta">{summary}</span>
      </div>
      <Stats stats={u.stats} />
      <div className="row rule-actions">
        {deleting ? (
          <>
            <button type="button" className="btn sm danger" aria-disabled={busy || undefined} onClick={() => !busy && onConfirmDelete()}>
              Delete rule
            </button>
            <button type="button" className="btn sm ghost" onClick={onCancelDelete}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn sm" aria-label={`Edit ${u.rule.name}`} onClick={onEdit}>
              Edit
            </button>
            <button type="button" className="btn sm ghost" aria-label={`Delete ${u.rule.name}`} onClick={onDelete}>
              Delete
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/** One block of the own-rule form: the draft and how to change it. */
type BlockProps = { d: RuleDraft; patch: (p: Partial<RuleDraft>) => void };

function RuleForm({
  draft: d,
  onChange: set,
  view,
  screens,
  taken,
  busy,
  onSave,
  onCancel,
}: {
  draft: RuleDraft;
  onChange: (d: RuleDraft) => void;
  view: ProjectRuleset;
  screens: readonly Screen[];
  taken: readonly string[];
  busy: boolean;
  onSave: (rule: UserRule) => void;
  onCancel: () => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const trial = useTrial(view);
  const patch = (p: Partial<RuleDraft>) => {
    setProblem(null);
    set({ ...d, ...p });
  };
  const built = () => {
    const r = ruleOf(d, taken);
    if ('error' in r) setProblem(r.error);
    return 'rule' in r ? r.rule : null;
  };
  return (
    <form
      className="rule-form"
      data-testid="rule-form"
      aria-label={d.id ? `Edit ${d.name}` : 'Add your own rule'}
      onSubmit={(e) => {
        e.preventDefault();
        const rule = built();
        if (rule && !busy) onSave(rule);
      }}
    >
      <h3 className="sub-head">{d.id ? 'Edit rule' : 'Add your own rule'}</h3>
      <Field label="Name">
        {() => (
          <input
            className="input"
            value={d.name}
            maxLength={80}
            placeholder="Board loads fast"
            onChange={(e) => patch({ name: e.target.value })}
          />
        )}
      </Field>
      <WhereBlock d={d} patch={patch} screens={screens} />
      <WhatBlock d={d} patch={patch} />
      {(d.what === 'count' || d.what === 'response_time') && <LimitBlock d={d} patch={patch} />}
      {problem && (
        <div className="notice danger" role="alert">
          {problem}
        </div>
      )}
      <div className="row wrap section-actions">
        <button
          type="button"
          className="btn"
          aria-disabled={!view.can_test || trial.pending || undefined}
          title={view.test_unavailable ?? undefined}
          onClick={() => {
            const rule = built();
            if (rule) trial.run(rule);
          }}
        >
          {trial.pending ? 'Testing…' : 'Test on last run'}
        </button>
        <button type="submit" className="btn primary" aria-disabled={busy || undefined}>
          {busy ? 'Saving…' : 'Save rule'}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {!view.can_test && view.test_unavailable && <span className="field-hint">{view.test_unavailable}</span>}
      <ErrorNote error={trial.error} />
      {trial.result && <TrialResult r={trial.result} />}
    </form>
  );
}

/** "Test on last run": the rule tried on the project's last run, nothing saved. */
function useTrial(view: ProjectRuleset) {
  const api = useApi();
  const [state, setState] = useState<{ result: TestRuleResponse | null; error: unknown; pending: boolean }>({
    result: null,
    error: null,
    pending: false,
  });
  const run = async (rule: UserRule) => {
    if (state.pending || !view.can_test) return;
    setState({ result: null, error: null, pending: true });
    try {
      const result = await api.call('testProjectRule', { params: { project_id: view.project_id }, body: { rule } });
      setState({ result, error: null, pending: false });
    } catch (error) {
      setState({ result: null, error, pending: false });
    }
  };
  return { ...state, run };
}

function WhereBlock({ d, patch, screens }: BlockProps & { screens: readonly Screen[] }) {
  return (
    <fieldset className="rule-block">
      <legend>Where</legend>
      <div className="row wrap">
        {(
          [
            ['any', 'Any screen'],
            ['screens', 'These screens'],
            ['name_contains', 'Screen name contains'],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="radio">
            <input type="radio" name="rule-where" checked={d.where === k} onChange={() => patch({ where: k })} />
            {label}
          </label>
        ))}
      </div>
      {d.where === 'screens' && <ScreenPicker screens={screens} value={d.screenIds} onChange={(screenIds) => patch({ screenIds })} />}
      {d.where === 'name_contains' && (
        <Field label="Part of the screen name">
          {() => <input className="input" value={d.nameText} placeholder="Board" onChange={(e) => patch({ nameText: e.target.value })} />}
        </Field>
      )}
    </fieldset>
  );
}

function WhatBlock({ d, patch }: BlockProps) {
  return (
    <fieldset className="rule-block">
      <legend>What</legend>
      <Field label="Type">
        {() => (
          <select
            className="select"
            value={d.what}
            onChange={(e) => patch({ what: RULE_KINDS.find((k) => k === e.target.value) ?? d.what })}
          >
            <option value="text_absent">Text is never shown</option>
            <option value="text_present">Text is shown</option>
            <option value="count">Count of items</option>
            <option value="element_visible">Element is visible</option>
            <option value="response_time">Response time</option>
          </select>
        )}
      </Field>
      {(d.what === 'text_present' || d.what === 'text_absent') && (
        <Field label="Text">
          {() => <input className="input" value={d.text} placeholder="undefined" onChange={(e) => patch({ text: e.target.value })} />}
        </Field>
      )}
      {d.what === 'count' && (
        <div className="form-grid">
          <Field label="What to count">
            {() => <input className="input" value={d.subject} placeholder="columns" onChange={(e) => patch({ subject: e.target.value })} />}
          </Field>
          <Field label="Compare">
            {() => (
              <select className="select" value={d.op} onChange={(e) => patch({ op: COUNT_OPS.find((o) => o === e.target.value) ?? d.op })}>
                {COUNT_OPS.map((op) => (
                  <option key={op} value={op}>
                    {OP_LABEL[op]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      )}
      {d.what === 'element_visible' && (
        <Field label="Element" hint="As a person would name it: “the Save button”, “the column headers”.">
          {() => <input className="input" value={d.element} onChange={(e) => patch({ element: e.target.value })} />}
        </Field>
      )}
    </fieldset>
  );
}

function LimitBlock({ d, patch }: BlockProps) {
  return (
    <fieldset className="rule-block">
      <legend>Limit</legend>
      <Field label={d.what === 'count' ? 'Number of items' : 'At most (ms)'}>
        {() => (
          <input
            className="input"
            type="number"
            min={d.what === 'count' ? 0 : 1}
            step={1}
            value={d.limit}
            placeholder={d.what === 'count' ? '5' : '2000'}
            onChange={(e) => patch({ limit: e.target.value })}
          />
        )}
      </Field>
    </fieldset>
  );
}

function ScreenPicker({
  screens,
  value,
  onChange,
}: {
  screens: readonly Screen[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  if (screens.length === 0) return <span className="field-hint">No screens on the map yet. Launch a run first, or match by name.</span>;
  return (
    <fieldset className="screen-pick">
      <legend className="meta">Screens ({value.length} picked)</legend>
      <div className="row wrap">
        {screens.map((s) => {
          const on = value.includes(s.id);
          return (
            <button
              key={s.id}
              type="button"
              className={`chip ${on ? 'active' : ''}`}
              aria-pressed={on}
              onClick={() => onChange(on ? value.filter((x) => x !== s.id) : [...value, s.id])}
            >
              {screenLabel(s).full}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function TrialResult({ r }: { r: TestRuleResponse }) {
  const { checked, hits, samples } = r.result;
  return (
    <div className="rule-trial" role="status" data-testid="rule-trial">
      <p>
        <strong>
          {hits} {hits === 1 ? 'hit' : 'hits'}
        </strong>{' '}
        in {checked} {checked === 1 ? 'action' : 'actions'} of the <Link to={`/runs/${r.run_id}`}>last run</Link>.
        {hits === 0 && ' The rule found nothing there.'}
      </p>
      {samples.length > 0 && (
        <ul className="trial-samples">
          {samples.map((s) => (
            <li key={s.fact_id}>
              <BlobImg image={s.frame} alt={`${s.screen_name} when the rule hit`} className="trial-frame" />
              <div className="rule-text">
                <span className="rule-name">{s.screen_name}</span>
                <span className="meta">{s.observed.effect}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// --- intuition

function Intuition({
  view,
  pending,
  saved,
  error,
  onSave,
}: {
  view: ProjectRuleset;
  pending: boolean;
  saved: boolean;
  error: unknown;
  onSave: (v: ProjectRuleset['intuition']) => void;
}) {
  const [draft, setDraft, dirty] = useDraft(view.intuition);
  const v = draft ?? view.intuition;
  const hintId = useId();
  return (
    <Section
      title="Intuition judge"
      right={
        <Toggle
          on={v.enabled}
          busy={pending}
          label="Intuition judge"
          testId="intuition-toggle"
          onChange={(enabled) => setDraft({ ...v, enabled })}
        />
      }
      testId="ruleset-intuition"
    >
      <p className="section-note">
        Off by default. When on, the engine also judges each action against how you say this app should behave, and raises a lead when it
        does not.
      </p>
      <Field label="How this app should behave" hint={`${v.app_behaviour.length} / 4000`}>
        {() => (
          <textarea
            className="textarea"
            rows={6}
            maxLength={4000}
            aria-describedby={hintId}
            value={v.app_behaviour}
            placeholder="Cards keep their order after a reload. Deleting asks first and can be undone."
            onChange={(e) => setDraft({ ...v, app_behaviour: e.target.value })}
          />
        )}
      </Field>
      <span id={hintId} className="field-hint">
        Plain sentences about what users expect. The engine reads them only while the judge is on.
      </span>
      <SaveRow dirty={dirty} pending={pending} saved={saved} error={error} onSave={() => onSave(v)} />
    </Section>
  );
}
