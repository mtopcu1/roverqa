// Settings › Limits & usage caps: account-level and per-run / per-day caps, their live state and recent trips,
// plus the agent timeouts.
import type { Timeouts, UsageCaps } from '@roverqa/shared';
import { Badge, Empty, ErrorNote, Loading, Table } from '../../components/ui.js';
import { relTime } from '../../data/format.js';
import { useM, useNow, useQ } from '../../data/hooks.js';
import { FieldScope, NumField, SaveRow, Section, SettingsPage, useDraft } from './common.js';

const STATE: Record<'ok' | 'no_new_jobs' | 'paused', { label: string; tone: 'accent' | 'warn' | 'danger' }> = {
  ok: { label: 'Jobs flow', tone: 'accent' },
  no_new_jobs: { label: 'No new jobs', tone: 'warn' },
  paused: { label: 'Fleet paused', tone: 'danger' },
};

const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v)} %`);

export function LimitsSection() {
  const settings = useQ('getSettings', {});
  const caps = settings.data?.usage_caps;
  const timeouts = settings.data?.timeouts;
  return (
    <SettingsPage section="limits" sub="Caps that stop runs or pause the fleet before they eat your Claude or vision budget.">
      <CapState />
      {!caps && (settings.error ? <ErrorNote error={settings.error} /> : <Loading />)}
      {caps && <CapsForm server={caps} />}
      <CapEvents />
      {timeouts && <TimeoutsForm server={timeouts} />}
    </SettingsPage>
  );
}

// One mutation per form, so each form shows only its own pending, saved and error state.
function CapsForm({ server }: { server: UsageCaps }) {
  const save = useM('updateSettings');
  const [draft, setC, dirty] = useDraft<UsageCaps>(server);
  const c = draft ?? server;
  const set =
    <K extends keyof UsageCaps>(k: K) =>
    (v: number | null) =>
      setC({ ...c, [k]: v });
  return (
    <Section title="Caps" testId="caps-form">
      <FieldScope error={save.error}>
        <div className="form-grid">
          <NumField
            label="Pause fleet at 7-day usage (%)"
            path="usage_caps.pause_fleet_seven_day_pct"
            min={0}
            max={100}
            value={c.pause_fleet_seven_day_pct}
            onChange={(v) => setC({ ...c, pause_fleet_seven_day_pct: v ?? 0 })}
          />
          <NumField
            label="No new job above 5-hour usage (%)"
            path="usage_caps.no_new_job_five_hour_pct"
            min={0}
            max={100}
            value={c.no_new_job_five_hour_pct}
            onChange={(v) => setC({ ...c, no_new_job_five_hour_pct: v ?? 0 })}
          />
        </div>
        <CapGroup per="run" title="Per run · the run stops, running jobs finish their step" c={c} set={set} />
        <CapGroup per="day" title="Per day (UTC) · the fleet pauses until tomorrow" c={c} set={set} />
        <span className="meta">Empty = off.</span>
        <SaveRow
          dirty={dirty}
          pending={save.isPending}
          saved={save.isSuccess}
          error={save.error}
          onSave={() => save.mutate({ body: { usage_caps: c } })}
        />
      </FieldScope>
    </Section>
  );
}

/** The per-run or per-day caps (null = off). */
function CapGroup({
  per,
  title,
  c,
  set,
}: {
  per: 'run' | 'day';
  title: string;
  c: UsageCaps;
  set: (k: keyof UsageCaps) => (v: number | null) => void;
}) {
  const key = <K extends 'agent_hours' | 'claude_pct' | 'vision_calls'>(k: K) => `${per}_max_${k}` as const;
  const name = (label: string) => `${label} per ${per}`;
  return (
    <>
      <h3 className="sub-head">{title}</h3>
      <div className="form-grid three">
        <NumField
          label="Agent-hours"
          name={name('Agent-hours')}
          path={`usage_caps.${key('agent_hours')}`}
          nullable
          min={0}
          step={0.5}
          value={c[key('agent_hours')]}
          onChange={set(key('agent_hours'))}
        />
        <NumField
          label="Claude 7-day points (%)"
          name={name('Claude 7-day points (%)')}
          path={`usage_caps.${key('claude_pct')}`}
          nullable
          min={0}
          max={100}
          value={c[key('claude_pct')]}
          onChange={set(key('claude_pct'))}
        />
        <NumField
          label="Vision calls"
          name={name('Vision calls')}
          path={`usage_caps.${key('vision_calls')}`}
          nullable
          min={1}
          step={1}
          value={c[key('vision_calls')]}
          onChange={set(key('vision_calls'))}
        />
      </div>
    </>
  );
}

function TimeoutsForm({ server }: { server: Timeouts }) {
  const saveT = useM('updateSettings');
  const [draft, setT, tDirty] = useDraft<Timeouts>(server);
  const t = draft ?? server;
  return (
    <Section title="Timeouts" testId="timeouts-form">
      <FieldScope error={saveT.error}>
        <div className="form-grid three">
          <NumField
            label="One act() (ms)"
            path="timeouts.act_ms"
            min={1}
            value={t.act_ms}
            onChange={(v) => setT({ ...t, act_ms: v ?? 1 })}
          />
          <NumField
            label="Re-plans per act()"
            path="timeouts.act_replan_limit"
            min={1}
            value={t.act_replan_limit}
            onChange={(v) => setT({ ...t, act_replan_limit: v ?? 1 })}
          />
          <NumField
            label="Settle after action (ms)"
            path="timeouts.settle_ms"
            min={0}
            value={t.settle_ms}
            onChange={(v) => setT({ ...t, settle_ms: v ?? 0 })}
          />
          <NumField
            label="Grace period before a second click (ms)"
            path="timeouts.grace_ms"
            min={0}
            value={t.grace_ms}
            onChange={(v) => setT({ ...t, grace_ms: v ?? 0 })}
          />
          <NumField
            label="Slow response from (ms)"
            path="timeouts.slow_response_ms"
            min={1}
            value={t.slow_response_ms}
            onChange={(v) => setT({ ...t, slow_response_ms: v ?? 1 })}
          />
          <NumField
            label="App ready (ms)"
            path="timeouts.app_ready_ms"
            min={1}
            value={t.app_ready_ms}
            onChange={(v) => setT({ ...t, app_ready_ms: v ?? 1 })}
          />
          <NumField
            label="Graceful stop (ms)"
            path="timeouts.stop_grace_ms"
            min={1}
            value={t.stop_grace_ms}
            onChange={(v) => setT({ ...t, stop_grace_ms: v ?? 1 })}
          />
          <NumField
            label="Claim lease (ms)"
            path="timeouts.claim_lease_ms"
            min={1}
            value={t.claim_lease_ms}
            onChange={(v) => setT({ ...t, claim_lease_ms: v ?? 1 })}
          />
        </div>
        <SaveRow
          dirty={tDirty}
          pending={saveT.isPending}
          saved={saveT.isSuccess}
          error={saveT.error}
          onSave={() => saveT.mutate({ body: { timeouts: t } })}
        />
      </FieldScope>
    </Section>
  );
}

function CapState() {
  const q = useQ('getUsageCaps', {}, { refetchInterval: 30_000 });
  const s = q.data;
  if (!s) return q.error ? <ErrorNote error={q.error} /> : null;
  const st = STATE[s.state];
  return (
    <div className="summary-cards" data-testid="cap-state">
      <div className="card summary-card">
        <div className="meta">State</div>
        <div className="summary-value">
          <Badge tone={st.tone}>{st.label}</Badge>
        </div>
      </div>
      <div className="card summary-card">
        <div className="meta">Claude account · 5 h / 7 d</div>
        <div className="summary-value">
          {pct(s.account.five_hour_pct)} / {pct(s.account.seven_day_pct)}
        </div>
      </div>
      <div className="card summary-card">
        <div className="meta">Today · agent-hours</div>
        <div className="summary-value">{s.day.agent_hours.toFixed(1)}</div>
      </div>
      <div className="card summary-card">
        <div className="meta">Today · vision calls</div>
        <div className="summary-value">{s.day.vision_calls}</div>
      </div>
    </div>
  );
}

function CapEvents() {
  const q = useQ('listUsageCapEvents', {});
  const now = useNow(30_000);
  const items = q.data?.items ?? [];
  return (
    <Section title="Recent cap trips" testId="cap-events">
      {!q.data && (q.error ? <ErrorNote error={q.error} /> : <Loading />)}
      {q.data && !items.length && <Empty>No cap was reached yet.</Empty>}
      {items.length > 0 && (
        <Table>
          <thead>
            <tr>
              <th>When</th>
              <th>Cap</th>
              <th>Value / limit</th>
              <th>Action</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.id}>
                <td className="secondary">{relTime(e.at, now)}</td>
                <td className="mono">{e.cap}</td>
                <td>
                  {e.value} / {e.limit}
                </td>
                <td>
                  <Badge tone={e.cleared_at ? 'neutral' : 'warn'}>{e.action.replaceAll('_', ' ')}</Badge>
                </td>
                <td className="secondary">{e.reason}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  );
}
