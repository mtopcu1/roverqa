// Settings › Health: one row per dependency with a status dot, detail, metric, Test button and a copyable fix.
// Control re-runs the checks every 60 s; "Test all" re-runs them now.
import type { HealthCheck } from '@roverqa/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Empty, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useNow, useQ } from '../../data/hooks.js';
import { checkedAgo, checkSource, healthTone, unhealthyInstance, usedBy } from '../../data/settings-view.js';
import { CopyButton, Dot, Section, SettingsPage } from './common.js';
import { SecretsCard } from './Secrets.js';
import { VisionEndpointCard } from './Vision.js';

/** Re-runs all checks (or one) and puts the fresh report in the cache. */
function useRunChecks() {
  const qc = useQueryClient();
  const run = useM('runHealthChecks');
  return {
    run: (check_id: string | null) =>
      run.mutate({ body: { check_id } }, { onSuccess: (report) => qc.setQueryData(['getHealthChecks', {}], report) }),
    pending: run.isPending,
    target: run.isPending ? (run.variables?.body?.check_id ?? 'all') : null,
    error: run.error,
  };
}

export function HealthSection() {
  const checks = useRunChecks();
  const settings = useQ('getSettings', {});
  const ep = settings.data?.vision_endpoints[0];
  return (
    <SettingsPage
      section="health"
      actions={
        <button type="button" className="btn primary" disabled={checks.pending} onClick={() => checks.run(null)}>
          {checks.target === 'all' ? 'Testing…' : 'Test all'}
        </button>
      }
    >
      <SystemHealth checks={checks} />
      <div className="two-col settings-pair">
        <SecretsCard compact />
        {ep ? (
          <VisionEndpointCard key={ep.id} endpointId={ep.id} compact />
        ) : (
          <Section title="Vision endpoint">
            <Empty>No vision endpoint yet. Add one under Vision models.</Empty>
          </Section>
        )}
      </div>
    </SettingsPage>
  );
}

function SystemHealth({ checks }: { checks: ReturnType<typeof useRunChecks> }) {
  const report = useQ('getHealthChecks', {}, { refetchInterval: 60_000 });
  const now = useNow(1000);
  const r = report.data;
  return (
    <Section
      title="System health"
      testId="health-checks"
      right={
        r && (
          <span className="meta">
            {checkedAgo(r.summary.checked_at, now)} · auto every {Math.round(r.interval_ms / 1000)} s
          </span>
        )
      }
    >
      {!r && (report.error ? <ErrorNote error={report.error} /> : <Loading what="Checking" />)}
      {r && !r.checks.length && <Empty>No checks have run yet. Press “Test all”.</Empty>}
      <div className="health-list">
        {r?.checks.map((c) => (
          <HealthRow
            key={c.id}
            c={c}
            now={now}
            testing={checks.target === c.id || checks.target === 'all'}
            onTest={() => checks.run(c.id)}
          />
        ))}
      </div>
      <ErrorNote error={checks.error} />
    </Section>
  );
}

export function HealthRow({ c, now, testing, onTest }: { c: HealthCheck; now: number; testing: boolean; onTest: () => void }) {
  const tone = healthTone(c.status);
  const bad = c.status === 'warn' || c.status === 'fail';
  // Target app rows: who checked the app (a host, an agent, control) and the projects on it.
  const about = [checkSource(c, now), usedBy(c)].filter(Boolean).join(' · ');
  return (
    <div className="health-row" data-testid="health-row" data-status={c.status}>
      <Dot tone={tone} />
      <div className="health-main">
        <div className="health-name">{c.name}</div>
        <div className={`health-detail ${bad ? `c-${tone}` : 'secondary'}`}>{c.detail}</div>
        {about && (
          <div className="health-source meta" data-testid="health-source">
            {about}
          </div>
        )}
        {c.unhealthy && c.unhealthy.length > 0 && (
          <ul className="health-instances" data-testid="health-instances">
            {c.unhealthy.map((u) => (
              <li key={`${u.project_id}:${u.instance_id}:${u.check}`}>{unhealthyInstance(u, now)}</li>
            ))}
          </ul>
        )}
        {c.fix && c.status !== 'ok' && (
          <div className={`fix ${tone}`}>
            <code>Fix: {c.fix}</code>
            <CopyButton text={c.fix} className="btn xs" />
          </div>
        )}
      </div>
      <span className="health-metric meta">{c.metric ?? ''}</span>
      <button type="button" className="btn sm" disabled={testing} onClick={onTest} aria-label={`Test ${c.name}`}>
        {testing ? 'Testing…' : 'Test'}
      </button>
    </div>
  );
}
