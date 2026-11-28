// Settings › Target app › App instances (docs/app-modes.md#one-app-per-agent): where the app runs, the copies of it
// control hands out (one job per copy at a time), and a live list with a Check that resets each copy.
import type { AppInstance, AppInstanceCheck, AppMode, ProjectConfig } from '@roverqa/shared';
import { useState } from 'react';
import { Badge, ErrorNote } from '../../components/ui.js';
import { useM, useQ } from '../../data/hooks.js';
import { Section } from './common.js';

type TargetApp = ProjectConfig['target'];

const MODES: { value: AppMode; label: string }[] = [
  { value: 'at_url', label: 'App at a URL' },
  { value: 'next_to_rover', label: 'App next to Rover' },
  { value: 'inside_agent', label: 'App inside the agent' },
];

const SERVES: { value: AppInstance['serves']; label: string }[] = [
  { value: 'all', label: 'All jobs' },
  { value: 'discovery', label: 'Discovery' },
  { value: 'verification', label: 'Verification' },
];

/** Mode, project reset URL and the instance list, edited in the Target app draft. */
export function AppInstancesEditor({ target: t, onChange }: { target: TargetApp; onChange: (patch: Partial<TargetApp>) => void }) {
  const mode = t.app_mode ?? 'at_url';
  const list = t.instances ?? [];
  const setAt = (i: number, patch: Partial<AppInstance>) => onChange({ instances: list.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const add = () =>
    onChange({
      instances: [
        ...list,
        { id: `app-${list.length + 1}`, url: '', reset_url: null, reset_command: null, serves: list.length === 0 ? 'discovery' : 'all' },
      ],
    });
  return (
    <div data-testid="app-instances-editor">
      <div className="form-grid">
        <label className="field">
          Where the app runs
          <select className="select" value={mode} onChange={(e) => onChange({ app_mode: e.target.value as AppMode })}>
            {MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Reset URL (fresh app before every session)
          <input
            className="input mono"
            value={t.reset_url ?? ''}
            placeholder="http://app:8080/__reset"
            onChange={(e) => onChange({ reset_url: e.target.value || null })}
          />
        </label>
      </div>
      {mode === 'inside_agent' ? (
        <p className="meta">Every agent runs its own copy of the app and resets it before each session. Control hands out no instances.</p>
      ) : (
        <>
          <p className="meta">
            One job per instance at a time. Without instances the ready URL is the only one, so jobs run one at a time.
          </p>
          {list.length > 0 && (
            <table className="table" aria-label="App instances">
              <thead>
                <tr>
                  <th style={{ width: '14%' }}>Name</th>
                  <th>URL</th>
                  <th>Reset URL or command</th>
                  <th style={{ width: '14%' }}>Used for</th>
                  <th style={{ width: 70 }}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.map((x, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rows are edited in place, ids change while typing
                  <tr key={i}>
                    <td>
                      <input
                        className="input mono"
                        aria-label="Instance name"
                        value={x.id}
                        onChange={(e) => setAt(i, { id: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="input mono"
                        aria-label="Instance URL"
                        value={x.url}
                        placeholder="http://app-1:8080"
                        onChange={(e) => setAt(i, { url: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        className="input mono"
                        aria-label="Instance reset"
                        value={x.reset_url ?? x.reset_command ?? ''}
                        placeholder="http://app-1:8080/__reset"
                        onChange={(e) => setAt(i, resetPatch(e.target.value))}
                      />
                    </td>
                    <td>
                      <select
                        className="select"
                        aria-label="Used for"
                        value={x.serves}
                        onChange={(e) => setAt(i, { serves: e.target.value as AppInstance['serves'] })}
                      >
                        {SERVES.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`Remove ${x.id}`}
                        onClick={() => onChange({ instances: list.filter((_, j) => j !== i) })}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="row">
            <button type="button" className="btn sm" onClick={add}>
              Add instance
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** A value starting with http(s):// is a reset URL, anything else a command the agent runs. */
function resetPatch(v: string): Pick<AppInstance, 'reset_url' | 'reset_command'> {
  const s = v.trim();
  if (!s) return { reset_url: null, reset_command: null };
  return /^https?:\/\//i.test(s) ? { reset_url: v, reset_command: null } : { reset_url: null, reset_command: v };
}

const CHECK_TONE = { ok: 'accent', warn: 'warn', fail: 'danger' } as const;

/** Saved instances, the job holding each, and a Check (reset from control, then load the URL). */
export function AppInstancesLive({ projectId }: { projectId: string }) {
  const q = useQ('listAppInstances', { params: { project_id: projectId } }, { refetchInterval: 5000 });
  const check = useM('checkAppInstance', ['listAppInstances']);
  const [results, setResults] = useState<Record<string, AppInstanceCheck>>({});
  const [pending, setPending] = useState<string | null>(null);
  const data = q.data;
  const runCheck = (instanceId: string) => {
    setPending(instanceId);
    check.mutate(
      { params: { project_id: projectId, instance_id: instanceId } },
      {
        onSuccess: (r) => setResults((m) => ({ ...m, [instanceId]: r })),
        onSettled: () => setPending(null),
      },
    );
  };
  return (
    <Section
      title="App instances"
      testId="app-instances"
      right={data && data.waiting_jobs > 0 ? <Badge tone="warn">{data.waiting_jobs} waiting for a free instance</Badge> : null}
    >
      {q.error && <ErrorNote error={q.error} />}
      {data?.mode === 'inside_agent' && <p className="meta">App inside the agent: every agent has its own app.</p>}
      {data && data.mode !== 'inside_agent' && data.instances.length === 0 && (
        <p className="meta">No app URL: set a ready URL or add instances.</p>
      )}
      {data && data.instances.length === 1 && (
        <p className="notice warn" data-testid="one-job-at-a-time">
          One app instance: jobs run one at a time, so a fleet of several agents waits. Add instances to run jobs in parallel.
        </p>
      )}
      {data && data.instances.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th style={{ width: '14%' }}>Name</th>
              <th>URL</th>
              <th style={{ width: '14%' }}>Used for</th>
              <th style={{ width: '18%' }}>In use by</th>
              <th>Check</th>
            </tr>
          </thead>
          <tbody>
            {data.instances.map(({ instance: i, implicit, job }) => {
              const r = results[i.id];
              return (
                <tr key={i.id} data-testid={`app-instance-${i.id}`}>
                  <td className="mono">
                    {i.id}
                    {implicit && <span className="meta"> (ready URL)</span>}
                  </td>
                  <td className="mono ellipsis" style={{ maxWidth: 220 }}>
                    {i.url}
                  </td>
                  <td>{SERVES.find((s) => s.value === i.serves)?.label}</td>
                  <td className="mono">{job ? `${job.kind} ${job.id}` : <span className="muted">free</span>}</td>
                  <td>
                    <div className="row">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={!!job || pending === i.id}
                        title={job ? 'In use: a reset now would pull the app from under its agent' : 'Reset it, then load its URL'}
                        aria-label={`Check ${i.id}`}
                        onClick={() => runCheck(i.id)}
                      >
                        {pending === i.id ? 'Checking…' : 'Check'}
                      </button>
                      {r && (
                        <span>
                          <Badge tone={CHECK_TONE[r.status]}>{r.status}</Badge> <span className="meta">{r.detail}</span>
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {check.error && <ErrorNote error={check.error} />}
    </Section>
  );
}
