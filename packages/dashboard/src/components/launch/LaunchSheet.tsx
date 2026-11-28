// The Launch sheet: one place to start agents. What (one smart text field), Who (personas × count), extra lines for
// mixed runs, Where (hosts and their slots, live), More options, and a footer that says what starts now and what waits.
// Opened from the sidebar Launch button, the `L` key, or any `?launch=` link (see open.ts).
import { DEFAULT_MISSION_TIMEOUT_MINUTES, type Host, type Persona, type Run } from '@roverqa/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { runNumber } from '../../data/derive.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import {
  agentCount,
  DEFAULT_EXPLORE_MINUTES,
  detectMode,
  draftFromRun,
  durationLabel,
  EXPLORE_DURATIONS,
  type ExtraLine,
  estimateMinutes,
  freshDraft,
  type LaunchDraft,
  launchProblem,
  loadLastWho,
  modeOf,
  nextLineKey,
  personaBlurb,
  saveLastWho,
  toFleet,
  type WhatMode,
} from '../../data/launch.js';
import { Badge, ErrorNote, LoadError } from '../ui.js';
import { SlotLegend, Squares, useCapacity } from './Capacity.js';
import type { LaunchRequest } from './open.js';

const MODE_LABEL: Record<WhatMode, string> = { explore: 'Explore', mission: 'Mission', changelog: 'Changelog' };
const MAX_PER_LINE = 64;

export function LaunchSheet({ request, onClose }: { request: LaunchRequest; onClose: () => void }) {
  const projectId = useProjectId();
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const personas = project.data?.personas ?? [];
  const [draft, setDraft] = useState<LaunchDraft | null>(null);
  const [build, setBuild] = useState('');
  const [fileIssues, setFileIssues] = useState<boolean | null>(null);
  const [keepSlot, setKeepSlot] = useState<boolean | null>(null);

  // First draft once the project is loaded: from the run, the persona, or the last used selection.
  const runId = request.kind === 'run' ? request.runId : null;
  const fromRun = useQ('getRun', runId ? { params: { run_id: runId } } : null);
  const requestKey = JSON.stringify(request);
  const initFor = useRef<string | null>(null);
  useEffect(() => {
    if (!project.data || !projectId || initFor.current === requestKey) return;
    if (request.kind === 'run') {
      if (!fromRun.data && !fromRun.error) return;
      initFor.current = requestKey;
      if (fromRun.data) {
        setDraft(draftFromRun(fromRun.data.run));
        setBuild(fromRun.data.run.build_id ?? '');
        setFileIssues(fromRun.data.run.file_issues ?? null);
        return;
      }
    }
    initFor.current = requestKey;
    if (request.kind === 'persona' && project.data.personas.some((p) => p.id === request.personaId)) {
      setDraft({ ...freshDraft(project.data.personas, null), who: { [request.personaId]: 1 } });
    } else {
      setDraft(freshDraft(project.data.personas, loadLastWho(projectId)));
    }
  }, [project.data, projectId, request, requestKey, fromRun.data, fromRun.error]);

  // Esc closes from anywhere in the sheet; focus starts in the text field.
  const textRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const ready = draft !== null;
  useEffect(() => {
    if (ready) textRef.current?.focus();
  }, [ready]);

  const reserveSetting = project.data?.reserve_verification_slots ?? 0;
  const keep = keepSlot ?? reserveSetting > 0;
  const reserve = keep ? Math.max(1, reserveSetting) : 0;
  const fleet = draft ? toFleet(draft, personas) : [];
  const agents = agentCount(fleet);
  const { plan } = useCapacity(agents, reserve);
  const github = project.data?.github ?? null;
  const fileDefault = github?.auto_file ?? false;

  const start = useM('startRun', ['listRuns']);
  const patchProject = useM('updateProject', ['getProject']);
  const navigate = useNavigate();
  const problem = draft ? launchProblem(draft, personas) : 'Loading…';

  const launch = () => {
    if (!draft || !projectId || problem || start.isPending) return;
    const mode = modeOf(draft);
    const body = {
      fleet,
      build_id: build.trim() || null,
      changelog: mode === 'changelog' ? draft.text.trim() : null,
      file_issues: github && fileIssues !== null && fileIssues !== fileDefault ? fileIssues : null,
    };
    const go = () =>
      start.mutate(
        { params: { project_id: projectId }, body },
        {
          onSuccess: () => {
            saveLastWho(projectId, draft.who);
            onClose();
            navigate('/runs');
          },
        },
      );
    // "Keep 1 slot for verification" is the project setting: changing it here changes it for the dispatcher too.
    if (keep !== reserveSetting > 0) {
      patchProject.mutate({ params: { project_id: projectId }, body: { reserve_verification_slots: reserve } }, { onSuccess: go });
    } else go();
  };

  // ⌘↵ / Ctrl↵ launches.
  const launchRef = useRef(launch);
  launchRef.current = launch;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        launchRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const recent = (runs.data?.items ?? []).slice(0, 3);
  const set = (patch: Partial<LaunchDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const minutes = estimateMinutes(fleet, plan?.wait ?? 0, plan ? plan.capacity - plan.reserved : 1);

  return (
    <>
      <div className="sheet-scrim" onClick={onClose} aria-hidden data-testid="launch-scrim" />
      <aside className="sheet" role="dialog" aria-modal="true" aria-labelledby="launch-title" data-testid="launch-sheet">
        <header className="sheet-head">
          <h2 id="launch-title">Launch</h2>
          {recent.length > 0 && (
            <span className="row sheet-again">
              <span className="meta">Run again:</span>
              {recent.map((r: Run) => (
                <button
                  key={r.id}
                  type="button"
                  className={`chip ${runId === r.id ? 'active' : ''}`}
                  onClick={() => {
                    initFor.current = null;
                    navigateLaunch(navigate, r.id);
                  }}
                >
                  #{runNumber(r, runs.data?.items ?? [])}
                </button>
              ))}
            </span>
          )}
          <span className="spacer" />
          <button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </header>

        <div className="sheet-body">
          {!draft ? (
            project.error ? (
              <LoadError what="the project" errors={[project.error]} onRetry={() => project.refetch()} />
            ) : (
              <p className="muted">Loading…</p>
            )
          ) : (
            <>
              <WhatSection key={requestKey} draft={draft} set={set} textRef={textRef} />
              <WhoSection draft={draft} personas={personas} set={set} onNavigate={onClose} />
              <LinesSection draft={draft} personas={personas} set={set} />
              <WhereSection plan={plan} reserve={reserve} />
              <details className="sheet-more" data-testid="launch-more">
                <summary className="sheet-more-sum">More options</summary>
                <label className="field">
                  Build label
                  <input
                    className="input"
                    value={build}
                    onChange={(e) => setBuild(e.target.value)}
                    placeholder="e.g. v1.4.0 or an image tag"
                  />
                </label>
                {github ? (
                  <label className="launch-check">
                    <input type="checkbox" checked={fileIssues ?? fileDefault} onChange={(e) => setFileIssues(e.target.checked)} />
                    File confirmed bugs to GitHub
                    <span className="meta launch-check-hint">{github.repo}</span>
                  </label>
                ) : (
                  <div className="launch-check">
                    <span className="muted">Filing confirmed bugs needs a repository.</span>
                    <Link className="meta sheet-link launch-check-hint" to="/settings/github" onClick={onClose}>
                      Connect a repository in Settings › GitHub
                    </Link>
                  </div>
                )}
                <label className="launch-check">
                  <input type="checkbox" checked={keep} onChange={(e) => setKeepSlot(e.target.checked)} />
                  Keep {Math.max(1, reserveSetting)} slot{Math.max(1, reserveSetting) === 1 ? '' : 's'} for verification
                  <span className="meta launch-check-hint">replays and cause analysis start without waiting; project setting</span>
                </label>
              </details>
            </>
          )}
        </div>

        <footer className="sheet-foot">
          <div className="sheet-foot-info">
            <span className="row">
              <strong>
                {agents} agent{agents === 1 ? '' : 's'}
              </strong>
              {plan && agents > 0 && (
                <>
                  {plan.start_now > 0 && <Badge tone="accent">{plan.start_now} start now</Badge>}
                  {plan.wait > 0 && <Badge tone="warn">{plan.wait} wait</Badge>}
                </>
              )}
              {agents > 0 && <span className="meta">{minutes === null ? 'until stopped' : `~${durationLabel(minutes)}`}</span>}
            </span>
            <span className="meta">
              {problem && problem !== 'Loading…'
                ? problem
                : plan
                  ? `Limit ${plan.capacity} agent${plan.capacity === 1 ? '' : 's'} across ${plan.hosts} host${plan.hosts === 1 ? '' : 's'}`
                  : ''}
            </span>
          </div>
          <ErrorNote error={start.error ?? patchProject.error} />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!!problem || start.isPending || patchProject.isPending}
            onClick={launch}
            data-testid="launch-submit"
          >
            Launch {agents} agent{agents === 1 ? '' : 's'} <kbd>{isMac() ? '⌘↵' : 'Ctrl↵'}</kbd>
          </button>
        </footer>
      </aside>
    </>
  );
}

function navigateLaunch(navigate: ReturnType<typeof useNavigate>, runId: string) {
  const p = new URLSearchParams(window.location.search);
  p.set('launch', `run:${runId}`);
  navigate({ search: `?${p}` }, { replace: true });
}

const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function Section({ title, right, children, testId }: { title: string; right?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="sheet-section" data-testid={testId}>
      <h3>
        <span className="sheet-section-title">{title}</span>
        <span className="spacer" />
        {right}
      </h3>
      {children}
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ What

function WhatSection({
  draft,
  set,
  textRef,
}: {
  draft: LaunchDraft;
  set: (p: Partial<LaunchDraft>) => void;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const projectId = useProjectId();
  const mode = modeOf(draft);
  const detected = detectMode(draft.text);
  const split = useM('splitChangelog');
  // Missions follow the text until someone edits them.
  const [edited, setEdited] = useState(draft.missions.length > 0);
  const text = draft.text;
  const splitMutate = split.mutate;
  // `set` changes every render; the timer must only restart when the text or the mode changes.
  const setRef = useRef(set);
  setRef.current = set;
  useEffect(() => {
    if (mode !== 'changelog' || edited || !projectId || !text.trim()) return;
    const t = setTimeout(
      () =>
        splitMutate(
          { params: { project_id: projectId }, body: { changelog: text } },
          { onSuccess: (r) => setRef.current({ missions: r.missions.map((m) => m.goal) }) },
        ),
      350,
    );
    return () => clearTimeout(t);
  }, [mode, edited, projectId, text, splitMutate]);

  return (
    <Section
      title="What"
      testId="launch-what"
      right={
        <span className="row">
          <span className="meta">{draft.override && draft.override !== detected ? 'picked' : 'detected'}</span>
          <div className="seg">
            {(['explore', 'mission', 'changelog'] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                className={mode === m ? 'active' : ''}
                onClick={() => set({ override: m === detected ? null : m })}
              >
                {MODE_LABEL[m]}
              </button>
            ))}
          </div>
        </span>
      }
    >
      <textarea
        ref={textRef}
        className="textarea what-input"
        aria-label="What should Rover do?"
        placeholder={'What should Rover do?\nEmpty: explore the app. One sentence: a mission. Release notes: one mission per change.'}
        rows={draft.text.includes('\n') ? 5 : 3}
        value={draft.text}
        onChange={(e) => set({ text: e.target.value, override: draft.override === 'explore' ? null : draft.override })}
      />
      {mode === 'explore' && (
        <>
          <div className="chips">
            {EXPLORE_DURATIONS.map((m) => (
              <button
                key={String(m)}
                type="button"
                aria-pressed={draft.minutes === m}
                className={`chip ${draft.minutes === m ? 'active' : ''}`}
                onClick={() => set({ minutes: m })}
              >
                {durationLabel(m)}
              </button>
            ))}
          </div>
          <p className="meta">
            Explores least-visited screens first{draft.text.trim() ? '. The text above is ignored while exploring.' : '.'}
          </p>
        </>
      )}
      {mode === 'mission' && (
        <p className="meta">Ends when the goal is reached, or after {durationLabel(DEFAULT_MISSION_TIMEOUT_MINUTES)}.</p>
      )}
      {mode === 'changelog' && (
        <div className="mission-list" data-testid="launch-missions">
          <span className="meta">
            {draft.missions.length} mission{draft.missions.length === 1 ? '' : 's'} · one per change, each up to{' '}
            {durationLabel(DEFAULT_MISSION_TIMEOUT_MINUTES)}
            {split.isPending ? ' · splitting…' : ''}
          </span>
          {draft.missions.map((m, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: missions are edited in place by position
            <div key={i} className="row">
              <input
                className="input"
                aria-label={`Mission ${i + 1}`}
                value={m}
                onChange={(e) => {
                  setEdited(true);
                  set({ missions: draft.missions.map((x, j) => (j === i ? e.target.value : x)) });
                }}
              />
              <button
                type="button"
                className="btn icon ghost sm"
                aria-label={`Remove mission ${i + 1}`}
                onClick={() => {
                  setEdited(true);
                  set({ missions: draft.missions.filter((_, j) => j !== i) });
                }}
              >
                ×
              </button>
            </div>
          ))}
          <span className="row">
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                setEdited(true);
                set({ missions: [...draft.missions, ''] });
              }}
            >
              + Add mission
            </button>
            {edited && (
              <button type="button" className="btn sm ghost" onClick={() => setEdited(false)}>
                Split the text again
              </button>
            )}
          </span>
          <ErrorNote error={split.error} />
        </div>
      )}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------- Who

function Stepper({ value, onChange, label }: { value: number; onChange: (n: number) => void; label: string }) {
  return (
    <fieldset className="stepper" aria-label={label}>
      <button type="button" className="stepper-btn" aria-label={`Fewer ${label}`} disabled={value <= 1} onClick={() => onChange(value - 1)}>
        −
      </button>
      <span className="mono" aria-live="polite">
        {value}
      </span>
      <button
        type="button"
        className="stepper-btn"
        aria-label={`More ${label}`}
        disabled={value >= MAX_PER_LINE}
        onClick={() => onChange(value + 1)}
      >
        +
      </button>
    </fieldset>
  );
}

function WhoSection({
  draft,
  personas,
  set,
  onNavigate,
}: {
  draft: LaunchDraft;
  personas: readonly Persona[];
  set: (p: Partial<LaunchDraft>) => void;
  onNavigate: () => void;
}) {
  const setCount = (id: string, n: number | null) => {
    const who = { ...draft.who };
    if (n === null) delete who[id];
    else who[id] = n;
    set({ who });
  };
  return (
    <Section
      title="Who"
      testId="launch-who"
      right={
        <span className="row">
          <Link className="meta sheet-link" to="/personas?new=1" onClick={onNavigate}>
            + New persona
          </Link>
          <Link className="meta sheet-link" to="/personas" onClick={onNavigate}>
            Edit personas
          </Link>
        </span>
      }
    >
      <div className="who-list">
        {personas.map((p) => {
          const n = draft.who[p.id];
          return (
            <div key={p.id} className={`who-row ${n ? 'on' : ''}`}>
              <label className="who-pick">
                <input type="checkbox" checked={!!n} onChange={(e) => setCount(p.id, e.target.checked ? 1 : null)} />
                <span className="who-text">
                  <span className="who-name">{p.name}</span>
                  <span className="meta ellipsis">{personaBlurb(p)}</span>
                </span>
              </label>
              {n ? <Stepper value={n} label={`${p.name} agents`} onChange={(v) => setCount(p.id, v)} /> : null}
            </div>
          );
        })}
        {!personas.length && <p className="muted">No personas yet.</p>}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------- extra lines

function LinesSection({
  draft,
  personas,
  set,
}: {
  draft: LaunchDraft;
  personas: readonly Persona[];
  set: (p: Partial<LaunchDraft>) => void;
}) {
  const upd = (key: number, patch: Partial<ExtraLine>) => set({ lines: draft.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) });
  return (
    <div className="extra-lines" data-testid="launch-lines">
      {draft.lines.map((l) => (
        <div key={l.key} className="extra-line">
          <select className="select" aria-label="Persona" value={l.persona_id} onChange={(e) => upd(l.key, { persona_id: e.target.value })}>
            {personas.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select
            className="select"
            aria-label="What"
            value={l.kind}
            onChange={(e) => upd(l.key, { kind: e.target.value as ExtraLine['kind'] })}
          >
            <option value="explore">Explore</option>
            <option value="mission">Mission</option>
          </select>
          {l.kind === 'mission' ? (
            <input
              className="input"
              aria-label="Mission goal"
              placeholder="Mission goal"
              value={l.goal}
              onChange={(e) => upd(l.key, { goal: e.target.value })}
            />
          ) : (
            <select
              className="select"
              aria-label="Duration"
              value={String(l.minutes)}
              onChange={(e) => upd(l.key, { minutes: e.target.value === 'null' ? null : Number(e.target.value) })}
            >
              {EXPLORE_DURATIONS.map((m) => (
                <option key={String(m)} value={String(m)}>
                  {durationLabel(m)}
                </option>
              ))}
            </select>
          )}
          <Stepper value={l.count} label="agents on this line" onChange={(v) => upd(l.key, { count: v })} />
          <button
            type="button"
            className="btn icon ghost sm"
            aria-label="Remove line"
            onClick={() => set({ lines: draft.lines.filter((x) => x.key !== l.key) })}
          >
            ×
          </button>
        </div>
      ))}
      {/* A line needs a persona: without one, Who says how to add one. */}
      {personas[0] && (
        <>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() =>
              personas[0] &&
              set({
                lines: [
                  ...draft.lines,
                  { key: nextLineKey(), persona_id: personas[0].id, kind: 'explore', goal: '', minutes: DEFAULT_EXPLORE_MINUTES, count: 1 },
                ],
              })
            }
          >
            + Add line
          </button>
          <span className="meta"> a different persona doing something else in the same run</span>
        </>
      )}
    </div>
  );
}

// ----------------------------------------------------------------------------------------------- Where

const HEALTH: Record<Host['status'], { label: string; tone: 'accent' | 'warn' | 'neutral' | 'danger' }> = {
  online: { label: 'healthy', tone: 'accent' },
  degraded: { label: 'degraded', tone: 'warn' },
  offline: { label: 'offline', tone: 'neutral' },
  pending: { label: 'not connected', tone: 'neutral' },
  revoked: { label: 'revoked', tone: 'danger' },
};

function WhereSection({ plan, reserve }: { plan: ReturnType<typeof useCapacity>['plan']; reserve: number }) {
  const hosts = useQ('listHosts', {});
  const projectId = useProjectId();
  const instances = useQ('listAppInstances', projectId ? { params: { project_id: projectId } } : null);
  const insideAgent = instances.data?.mode === 'inside_agent';
  const byId = new Map((hosts.data ?? []).map((h) => [h.id, h]));
  const discoveryApps = instances.data?.instances.filter((i) => i.instance.serves !== 'verification').length ?? null;
  const agents = plan ? plan.start_now + plan.wait : 0;
  return (
    <Section
      title="Where"
      testId="launch-where"
      right={
        <Link className="meta sheet-link" to="/settings/hosts">
          Limits: Settings › Hosts →
        </Link>
      }
    >
      {!plan ? (
        <p className="muted">Loading hosts…</p>
      ) : (
        <div className="host-rows">
          {plan.slots.map((s) => {
            const h = byId.get(s.id);
            if (!h) return null;
            const health = h.draining ? { label: 'draining', tone: 'neutral' as const } : HEALTH[h.status];
            return (
              <div key={s.id} className={`host-row ${s.counted ? '' : 'off'}`} data-testid={`launch-host-${s.id}`}>
                <div className="host-row-name">
                  <span className="row">
                    <strong className="ellipsis">{h.platform === 'manual' ? 'Agents started by hand' : h.name}</strong>
                    <Badge tone={health.tone}>{health.label}</Badge>
                  </span>
                  <span className="meta ellipsis">{hostSubline(h, insideAgent)}</span>
                </div>
                <Squares squares={s.squares} />
                <span className="meta host-row-max">{h.max_agents} max</span>
              </div>
            );
          })}
          {plan.wait > 0 && (
            <div className="host-row">
              <div className="host-row-name">
                <strong>Waiting for a slot</strong>
                <span className="meta">start as running agents finish</span>
              </div>
              <Squares squares={Array(plan.wait).fill('wait')} />
              <span />
            </div>
          )}
          {!plan.slots.length && <p className="muted">No agent hosts yet. Add one in Settings › Hosts, or start an agent by hand.</p>}
        </div>
      )}
      <SlotLegend reserve={reserve > 0} />
      {discoveryApps !== null && !insideAgent && (discoveryApps === 1 || agents > discoveryApps) && (
        <p className="notice warn" data-testid="launch-app-instances">
          {discoveryApps === 1
            ? 'One app URL: jobs run one at a time. Add app instances in Settings › Target app to run them in parallel.'
            : `${discoveryApps} app instances: at most ${discoveryApps} jobs run at once, the rest wait.`}
        </p>
      )}
    </Section>
  );
}

function hostSubline(h: Host, insideAgent: boolean): string {
  if (h.platform === 'manual') return 'agents started by hand · 1 agent = 1 slot';
  const where = h.hostname ? `${h.hostname} · ` : '';
  if (h.problem && h.status !== 'online') return `${where}${h.problem.message}`;
  return `${where}${insideAgent ? 'app inside the agent' : 'shared app'}`;
}
