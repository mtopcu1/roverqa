// Flows view: every tested flow as a horizontal lane of steps, start screen on the left. Agent journeys are cut at
// each `route_to` (heading for a newly picked target); every finding's repro path is a lane too. A return to a
// screen already in the lane is a curved arrow above the lane in the info colour, with a ↺ badge on the target step.
// A shortened repro lane carries its layer badge and shows the full journey faded behind the short path.
import type { Finding, Screen } from '@roverqa/shared';
import { useMemo, useState } from 'react';
import { type FlowLane, journeyLanes, loopLevels, personaName, reproLane, screenLabel } from '../../data/derive.js';
import { useManySessionSteps, useProjectId, useQ } from '../../data/hooks.js';
import { ReproBadge } from '../repro/ReproBadge.js';
import { Empty } from '../ui.js';
import { ScreenCard } from './ScreenCard.js';

const STEP_W = 150;
const GAP = 40;
const STEP_H = 46;
const ARC_BASE = 34;
const ARC_STEP = 18;
/** Arcs higher than this many levels share the top level, so long journeys stay compact. */
const MAX_LEVEL = 4;

export interface FlowFilters {
  run: string | null;
  agent: string | null;
  persona: string | null;
  finding: string | null;
}

export function FlowsView({
  screens,
  selectedId,
  filters,
  onFilter,
  onSelect,
}: {
  screens: Screen[];
  selectedId: string | null;
  filters: FlowFilters;
  onFilter: (f: Partial<FlowFilters>) => void;
  onSelect: (id: string | null) => void;
}) {
  const projectId = useProjectId();
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 100 } } : null);
  const runItems = runs.data?.items ?? [];
  const findings = useQ('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const findingItems = findings.data?.items ?? [];
  const finding: Finding | null = findingItems.find((f) => f.id === filters.finding) ?? null;
  // A finding's flows live in the run it was reported in.
  const findingSession = finding?.reported_session_id ?? null;
  const findingStep = useQ('getStep', finding ? { params: { step_id: finding.reported_step_id } } : null);
  const runId =
    filters.run ?? findingStep.data?.run_id ?? (finding ? null : (runItems.find((r) => r.status === 'running') ?? runItems[0])?.id) ?? null;
  const detail = useQ('getRun', runId ? { params: { run_id: runId } } : null);
  const agents = useQ('listAgents', {});
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const personas = project.data?.personas ?? [];
  const jobs = detail.data?.jobs ?? [];
  const allSessions = detail.data?.sessions ?? [];
  const jobOf = (sessionId: string) => jobs.find((j) => j.id === allSessions.find((s) => s.id === sessionId)?.job_id);
  const sessions = allSessions.filter((s) => {
    const j = jobs.find((x) => x.id === s.job_id);
    if (filters.agent && j?.agent_id !== filters.agent) return false;
    if (filters.persona && j?.persona_id !== filters.persona) return false;
    if (findingSession && s.id !== findingSession) return false;
    return true;
  });
  const stepQueries = useManySessionSteps(sessions.map((s) => s.id));
  const steps = stepQueries.flatMap((q) => q.data ?? []);

  const byId = useMemo(() => new Map(screens.map((s) => [s.id, s])), [screens]);
  const known = useMemo(() => new Set(screens.map((s) => s.id)), [screens]);
  const nameOf = (id: string) => (byId.get(id) ? screenLabel(byId.get(id)!).full : id);

  // Cheap to derive, and `steps` is a fresh array on every render, so no memo.
  const lanes: FlowLane[] = (() => {
    const agentName = (id: string | null | undefined) => agents.data?.find((a) => a.id === id)?.name ?? 'agent';
    const title = (sessionId: string) => {
      const j = jobOf(sessionId);
      const s = allSessions.find((x) => x.id === sessionId);
      return {
        title: `${agentName(j?.agent_id)} · session ${s?.index ?? '?'}`,
        sub: [j ? personaName(personas, j.persona_id) : null, j?.kind === 'repro' ? 'repro job' : null].filter(Boolean).join(' · '),
      };
    };
    let journeys = journeyLanes(steps, known, nameOf, title);
    if (finding) journeys = journeys.filter((l) => l.steps.some((s) => s.step_id === finding.reported_step_id));
    const sessionIds = new Set(sessions.map((s) => s.id));
    const repros = (finding ? [finding] : findingItems.filter((f) => sessionIds.has(f.reported_session_id)))
      .map((f) => reproLane(f, known, nameOf))
      .filter((l): l is FlowLane => !!l);
    return [...repros, ...journeys];
  })();

  const agentOptions = [...new Set(jobs.map((j) => j.agent_id).filter((x): x is string => !!x))];
  const personaOptions = [...new Set(jobs.map((j) => j.persona_id))];
  const loading = runs.isLoading || detail.isLoading || stepQueries.some((q) => q.isLoading);

  return (
    <div className="flows-view" data-testid="flows-view">
      <fieldset className="flow-filters">
        <legend className="sr-only">Filter flows</legend>
        <label>
          Run
          <select className="input sm" value={runId ?? ''} onChange={(e) => onFilter({ run: e.target.value || null, finding: null })}>
            {runItems.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id} · {r.status}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agent
          <select className="input sm" value={filters.agent ?? ''} onChange={(e) => onFilter({ agent: e.target.value || null })}>
            <option value="">All agents</option>
            {agentOptions.map((a) => (
              <option key={a} value={a}>
                {agents.data?.find((x) => x.id === a)?.name ?? a}
              </option>
            ))}
          </select>
        </label>
        <label>
          Persona
          <select className="input sm" value={filters.persona ?? ''} onChange={(e) => onFilter({ persona: e.target.value || null })}>
            <option value="">All personas</option>
            {personaOptions.map((p) => (
              <option key={p} value={p}>
                {personaName(personas, p)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Finding
          <select
            className="input sm"
            value={filters.finding ?? ''}
            onChange={(e) => onFilter({ finding: e.target.value || null, run: null })}
          >
            <option value="">All findings</option>
            {findingItems.map((f) => (
              <option key={f.id} value={f.id}>
                {f.title}
              </option>
            ))}
          </select>
        </label>
        <span className="muted">
          {lanes.length} flow{lanes.length === 1 ? '' : 's'} · {lanes.reduce((n, l) => n + l.loops.length, 0)} loops
        </span>
      </fieldset>
      <div className="flow-lanes">
        {lanes.map((l) => (
          <LaneView key={l.id} lane={l} byId={byId} selectedId={selectedId} onSelect={onSelect} />
        ))}
        {!lanes.length && !loading && <Empty>No flows for these filters yet.</Empty>}
      </div>
    </div>
  );
}

function LaneView({
  lane,
  byId,
  selectedId,
  onSelect,
}: {
  lane: FlowLane;
  byId: Map<string, Screen>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = `lane-body-${lane.id.replace(/[^a-z0-9]/gi, '-')}`;
  const layer = lane.repro && lane.repro.state !== 'analysing' && lane.repro.state !== 'not_analysed' ? ` layer-${lane.repro.state}` : '';

  return (
    <section className={`flow-lane ${lane.kind}${layer}`} data-testid="flow-lane" data-lane={lane.id} aria-label={lane.title}>
      <button type="button" className="flow-lane-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
        <span className="caret" aria-hidden>
          {open ? '▾' : '▸'}
        </span>
        <span className={`badge ${lane.kind === 'repro' ? 'warn' : 'neutral'}`}>{lane.kind === 'repro' ? 'repro' : 'journey'}</span>
        {lane.repro && <ReproBadge badge={lane.repro} />}
        <span className="title">{lane.title}</span>
        <span className="muted">
          {lane.sub ? `${lane.sub} · ` : ''}
          {lane.steps.length} steps{lane.loops.length ? ` · ${lane.loops.length} loop${lane.loops.length === 1 ? '' : 's'}` : ''}
        </span>
      </button>
      {open && (
        <div className="flow-lane-body" id={bodyId}>
          <Track
            steps={lane.steps}
            loops={lane.loops}
            title={lane.title}
            id={bodyId}
            byId={byId}
            selectedId={selectedId}
            onSelect={onSelect}
          />
          {lane.behind && (
            <div className="flow-behind" data-testid="flow-behind">
              <p className="flow-behind-label">Full journey · {lane.behind.count} steps</p>
              <Track
                steps={lane.behind.steps}
                loops={lane.behind.loops}
                title={`${lane.title}, full journey`}
                id={`${bodyId}-behind`}
                byId={byId}
                selectedId={selectedId}
                onSelect={onSelect}
                testId="flow-behind-step"
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function Track({
  steps,
  loops,
  title,
  id,
  byId,
  selectedId,
  onSelect,
  testId = 'flow-step',
}: {
  steps: FlowLane['steps'];
  loops: FlowLane['loops'];
  title: string;
  id: string;
  byId: Map<string, Screen>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  testId?: string;
}) {
  const levels = loopLevels(loops).map((l) => Math.min(l, MAX_LEVEL));
  const arcSpace = loops.length ? ARC_BASE + Math.max(...levels) * ARC_STEP + 22 : 12;
  const width = steps.length * (STEP_W + GAP) - GAP;
  const height = arcSpace + STEP_H + 8;
  const loopsInto = new Map<number, number>();
  for (const l of loops) loopsInto.set(l.to, (loopsInto.get(l.to) ?? 0) + 1);
  const cx = (i: number) => i * (STEP_W + GAP) + STEP_W / 2;

  return (
    <div className="flow-track" style={{ width, height }}>
      <svg className="flow-svg" width={width} height={height} aria-hidden>
        <defs>
          <marker id={`fwd-${id}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" className="flow-arrowhead" />
          </marker>
          <marker id={`loop-${id}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" className="flow-loop-head" />
          </marker>
        </defs>
        {steps.slice(1).map((_, i) => (
          <line
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
            key={i}
            className="flow-fwd"
            x1={i * (STEP_W + GAP) + STEP_W + 3}
            x2={(i + 1) * (STEP_W + GAP) - 3}
            y1={arcSpace + STEP_H / 2}
            y2={arcSpace + STEP_H / 2}
            markerEnd={`url(#fwd-${id})`}
          />
        ))}
        {loops.map((l, i) => {
          const h = ARC_BASE + levels[i]! * ARC_STEP;
          const x1 = cx(l.from) + 10;
          const x2 = cx(l.to) - 10;
          const y = arcSpace - 2;
          return (
            <g key={`${l.from}-${l.to}`} className="flow-loop" data-testid={testId === 'flow-step' ? 'flow-loop' : undefined}>
              <path d={`M ${x1} ${y} C ${x1} ${y - h}, ${x2} ${y - h}, ${x2} ${y}`} markerEnd={`url(#loop-${id})`} />
              <text x={(x1 + x2) / 2} y={y - h * 0.75 - 5} textAnchor="middle">
                ↺ {l.label}
              </text>
            </g>
          );
        })}
      </svg>
      <ol className="flow-steps" aria-label={`Steps of ${title}`}>
        {steps.map((s, i) => {
          const screen = byId.get(s.screen_id);
          if (!screen) return null;
          const back = loops.find((l) => l.from === i);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
            <li key={i} className="flow-step" style={{ left: i * (STEP_W + GAP), top: arcSpace, width: STEP_W }}>
              <ScreenCard
                screen={screen}
                size="sm"
                selected={screen.id === selectedId}
                loops={loopsInto.get(i) ?? 0}
                note={back ? `step ${i + 1} · ${back.label}` : `step ${i + 1}`}
                onSelect={(sid) => onSelect(sid)}
                testId={testId}
              />
            </li>
          );
        })}
      </ol>
    </div>
  );
}
