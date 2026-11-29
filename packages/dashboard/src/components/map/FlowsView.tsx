// Flows view: findings first, each as a lane of its direct path (the layer's short path; the full path collapsed under
// it; the status line while no direct path is computed), filtered by status / repro layer / repo chips or picked with
// a searchable finding picker. Agent journeys (discovery flows, cut at each `route_to`) follow, collapsed. A return to
// a screen already in the lane is one curved arrow above the lane per target screen (↺×N when it happens N times);
// past a few arrows the rest show on hover.
import type { FindingSummary, Screen } from '@roverqa/shared';
import { type KeyboardEvent, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { FINDING_UI, findingGroup, journeyLanes, loopLevels, personaName, reproBadge, screenLabel } from '../../data/derive.js';
import { useM, useManySessionSteps, usePipeline, useProjectId, useQ } from '../../data/hooks.js';
import { entryOfFinding, findingStatusLine } from '../../data/pipeline-view.js';
import { pageCount } from '../../data/run-number.js';
import { FullPath } from '../repro/FullPath.js';
import { ReproBadge } from '../repro/ReproBadge.js';
import { Empty, ErrorNote } from '../ui.js';
import {
  type ChipSelection,
  capLoops,
  chipCounts,
  DEFAULT_STATUS,
  type FindingLane,
  filterByChips,
  findingLane,
  LAYER_CHIPS,
  loopText,
  type MergedLoop,
  mergeLoops,
  parseChips,
  reposOf,
  STATUS_CHIPS,
  searchFindings,
  serializeChips,
  sortForPicker,
  type Track,
  toggle,
} from './flow-model.js';
import { ScreenCard } from './ScreenCard.js';
import './flows.css';

const STEP_W = 150;
const GAP = 40;
const STEP_H = 46;
const ARC_BASE = 34;
const ARC_STEP = 18;
/** Arcs higher than this many levels share the top level, so long journeys stay compact. */
const MAX_LEVEL = 4;
/** Loop arrows drawn at rest per lane; the rest show while the lane is hovered or focused. */
const LOOP_CAP = 4;

export interface FlowFilters {
  run: string | null;
  agent: string | null;
  persona: string | null;
  finding: string | null;
  /** Chip selections as URL values (comma-separated; absent = default, `any` = none). */
  status: string | null;
  layer: string | null;
  repo: string | null;
  /** `1` when the Agent journeys section is open. */
  journeys: string | null;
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
  const findings = useQ('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const paths = useQ('listFindingPaths', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const findingItems = findings.data?.items ?? [];
  const pathsById = useMemo(() => new Map((paths.data?.items ?? []).map((p) => [p.id, p])), [paths.data]);
  const picked: FindingSummary | null = findingItems.find((f) => f.id === filters.finding) ?? null;

  const byId = useMemo(() => new Map(screens.map((s) => [s.id, s])), [screens]);
  const known = useMemo(() => new Set(screens.map((s) => s.id)), [screens]);
  const nameOf = (id: string) => (byId.get(id) ? screenLabel(byId.get(id)!).full : id);

  const sel: ChipSelection = {
    status: parseChips(filters.status, DEFAULT_STATUS),
    layer: parseChips(filters.layer),
    repo: parseChips(filters.repo),
  };
  const counts = countLabels(chipCounts(findingItems, sel), findings.data);
  const repos = reposOf(findingItems);
  const shown = picked ? [picked] : filterByChips(findingItems, sel);
  const lanes: FindingLane[] = shown.map((f) => findingLane(f, pathsById.get(f.id), known, nameOf));
  const setChips = (dim: keyof ChipSelection, next: string[]) =>
    onFilter({ [dim]: serializeChips(next, dim === 'status' ? DEFAULT_STATUS : []), finding: null });

  return (
    <div className="flows-view" data-testid="flows-view">
      <section className="flow-section" aria-labelledby="flow-findings-title" data-testid="flow-findings">
        <div className="flow-section-head">
          <h2 id="flow-findings-title" className="flow-section-title">
            Findings
          </h2>
          <span className="muted" data-testid="flow-findings-count">
            {lanes.length} of {pageCount(findingItems.length, findings.data)}
          </span>
          <span className="spacer" />
          <FindingPicker findings={findingItems} value={picked} onPick={(id) => onFilter({ finding: id, run: null })} />
        </div>
        <div className={`flow-chips ${picked ? 'inactive' : ''}`} data-testid="flow-chips">
          <ChipRow
            label="Status"
            dim="status"
            chips={STATUS_CHIPS.map((c) => ({ key: c.key, label: c.label }))}
            selected={sel.status}
            counts={counts.status}
            onChange={(n) => setChips('status', n)}
          />
          <ChipRow
            label="Repro layer"
            dim="layer"
            chips={LAYER_CHIPS.map((c) => ({ key: c.key, label: c.label }))}
            selected={sel.layer}
            counts={counts.layer}
            onChange={(n) => setChips('layer', n)}
          />
          {repos.length > 1 && (
            <ChipRow
              label="Repo"
              dim="repo"
              chips={repos.map((r) => ({ key: r, label: r }))}
              selected={sel.repo}
              counts={counts.repo}
              onChange={(n) => setChips('repo', n)}
            />
          )}
        </div>
        {picked && <p className="flow-picked-note muted">Showing one finding; the chips apply again once the picker is cleared.</p>}
        <div className="flow-lanes">
          {lanes.map((l) => (
            <FindingLaneView key={l.id} lane={l} byId={byId} selectedId={selectedId} onSelect={onSelect} />
          ))}
          {!lanes.length && !findings.isLoading && <Empty>No findings for these filters.</Empty>}
        </div>
      </section>
      <AgentJourneys
        screens={byId}
        known={known}
        nameOf={nameOf}
        finding={picked}
        filters={filters}
        onFilter={onFilter}
        selectedId={selectedId}
        onSelect={onSelect}
      />
    </div>
  );
}

// ------------------------------------------------------------------ chips

/** Chip counts as they read: "12+" when they come from the first page of a longer findings list. */
function countLabels(counts: ReturnType<typeof chipCounts>, list: Parameters<typeof pageCount>[1]) {
  const label = (c: Record<string, number>) => Object.fromEntries(Object.entries(c).map(([k, n]) => [k, pageCount(n, list)]));
  return { status: label(counts.status), layer: label(counts.layer), repo: label(counts.repo) };
}

function ChipRow({
  label,
  dim,
  chips,
  selected,
  counts,
  onChange,
}: {
  label: string;
  dim: string;
  chips: { key: string; label: string }[];
  selected: readonly string[];
  counts: Record<string, string>;
  onChange: (next: string[]) => void;
}) {
  return (
    <fieldset className="flow-chip-row" data-testid={`flow-chips-${dim}`}>
      <legend className="flow-chip-label">{label}</legend>
      <div className="chips">
        {chips.map((c) => {
          const on = selected.includes(c.key);
          return (
            <button
              key={c.key}
              type="button"
              className={`chip ${on ? 'active' : ''}`}
              aria-pressed={on}
              onClick={() => onChange(toggle(selected, c.key))}
              data-testid="flow-chip"
              data-chip={c.key}
            >
              {c.label}
              <span className="chip-count">{counts[c.key] ?? '0'}</span>
            </button>
          );
        })}
        {selected.length > 0 && (
          <button type="button" className="btn sm ghost" onClick={() => onChange([])} data-testid="flow-chips-clear">
            Any
          </button>
        )}
      </div>
    </fieldset>
  );
}

// ------------------------------------------------------------------ finding picker

function FindingPicker({
  findings,
  value,
  onPick,
}: {
  findings: FindingSummary[];
  value: FindingSummary | null;
  onPick: (id: string | null) => void;
}) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const options = searchFindings(sortForPicker(findings), q);
  const choose = (f: FindingSummary) => {
    onPick(f.id);
    setQ('');
    setOpen(false);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (options.length ? (a + d + options.length) % options.length : 0));
    } else if (e.key === 'Enter' && open && options[active]) {
      e.preventDefault();
      choose(options[active]);
    } else if (e.key === 'Escape') {
      if (open) setOpen(false);
      else setQ('');
    }
  };
  const optId = (i: number) => `${listId}-opt-${i}`;

  return (
    <div className="finding-picker" data-testid="finding-picker">
      <label className="sr-only" htmlFor={`${listId}-input`}>
        Find a finding
      </label>
      <input
        ref={input}
        id={`${listId}-input`}
        className="input sm"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && options[active] ? optId(active) : undefined}
        placeholder={value ? value.title : 'Find a finding…'}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKey}
        data-testid="finding-picker-input"
      />
      {value && (
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => {
            onPick(null);
            input.current?.focus();
          }}
          data-testid="finding-picker-clear"
        >
          Clear
        </button>
      )}
      {open && (
        <div id={listId} role="listbox" className="finding-picker-list" aria-label="Findings" data-testid="finding-picker-list">
          {options.map((f, i) => {
            const ui = FINDING_UI[f.status];
            return (
              // Keyboard: the combobox input handles arrows and Enter (aria-activedescendant).
              // biome-ignore lint/a11y/useKeyWithClickEvents: listbox options are driven from the input
              <div
                key={f.id}
                id={optId(i)}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                className={`finding-picker-opt ${i === active ? 'active' : ''} ${value?.id === f.id ? 'current' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => choose(f)}
                data-testid="finding-picker-option"
                data-group={findingGroup(f.status)}
              >
                <span className={`badge ${ui.tone}`}>{ui.label}</span>
                <span className="title">{f.title}</span>
              </div>
            );
          })}
          {!options.length && <div className="finding-picker-empty muted">No finding matches “{q}”.</div>}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ finding lanes

function FindingLaneView({
  lane,
  byId,
  selectedId,
  onSelect,
}: {
  lane: FindingLane;
  byId: Map<string, Screen>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const f = lane.finding;
  const [open, setOpen] = useState(true);
  const action = useM('findingAction');
  const badge = reproBadge(f);
  const offerAnalyze = badge?.state === 'not_analysed';
  const bodyId = `lane-body-${lane.id.replace(/[^a-z0-9]/gi, '-')}`;
  const mainIds = new Set(lane.main.steps.map((s) => s.step_id).filter(Boolean));
  // Short-path steps with no recorded step (the start, a route) match the full journey by screen.
  const mainScreens = new Set(lane.main.steps.filter((s) => !s.step_id).map((s) => s.screen_id));
  const pipeline = usePipeline().data;
  const agents = useQ('listAgents', {});
  const status = findingStatusLine(f, entryOfFinding(pipeline, f.id), (id) => agents.data?.find((a) => a.id === id)?.name ?? id);
  const what =
    lane.mainKind === 'direct'
      ? `direct path · ${lane.mainSteps} of ${lane.fullSteps} steps`
      : lane.mainKind === 'unexplained'
        ? 'cause not found'
        : 'direct path not computed yet';

  return (
    <section
      className={`flow-lane repro layer-${badge?.state ?? 'none'}`}
      data-testid="flow-lane"
      data-lane={lane.id}
      data-path={lane.mainKind}
      aria-label={f.title}
    >
      <div className="flow-lane-bar">
        <button
          type="button"
          className="flow-lane-head"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
          title={f.title}
        >
          <span className="caret" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
          <span className="title">{f.title}</span>
          <span className="muted">{what}</span>
        </button>
        {badge ? (
          <ReproBadge badge={badge} cause={false} />
        ) : (
          <span className={`badge ${FINDING_UI[f.status].tone}`}>{FINDING_UI[f.status].label}</span>
        )}
        {offerAnalyze && (
          <button
            type="button"
            className="btn sm"
            disabled={action.isPending}
            onClick={() => action.mutate({ params: { finding_id: f.id }, body: { action: 'analyze_repro', note: null } })}
            data-testid="flow-analyze"
          >
            Analyse
          </button>
        )}
        <Link className="btn sm ghost" to={`/findings/${f.id}`}>
          Open
        </Link>
      </div>
      <ErrorNote error={action.error} />
      {open && (
        <div className="flow-lane-body" id={bodyId}>
          {lane.mainKind === 'direct' ? (
            <TrackView
              id={`${bodyId}-main`}
              track={lane.main}
              label={`Direct path of ${f.title}`}
              byId={byId}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          ) : lane.mainKind === 'unexplained' ? (
            <p className="notice warn flow-no-path" data-testid="flow-cause-not-found">
              Cause not found: no shorter path reproduced this bug. The full path below is the only known repro.
            </p>
          ) : (
            <p className="flow-no-path muted" data-testid="flow-no-path">
              <span data-testid="status-line">{status}</span>
              {lane.full ? '' : ' · no repro path recorded yet'}
            </p>
          )}
          {lane.full && (
            <FullPath steps={lane.fullSteps}>
              <div className="flow-full" data-testid="flow-behind">
                {lane.mainKind === 'direct' && <p className="flow-full-label muted">Steps on the direct path stay bright.</p>}
                <TrackView
                  id={`${bodyId}-full`}
                  track={lane.full}
                  label={`Full path of ${f.title}`}
                  byId={byId}
                  selectedId={selectedId}
                  onSelect={onSelect}
                  ghost
                  onPath={(s) => lane.mainKind !== 'direct' || (!!s.step_id && mainIds.has(s.step_id)) || mainScreens.has(s.screen_id)}
                />
              </div>
            </FullPath>
          )}
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ agent journeys

function AgentJourneys({
  screens: byId,
  known,
  nameOf,
  finding,
  filters,
  onFilter,
  selectedId,
  onSelect,
}: {
  screens: Map<string, Screen>;
  known: ReadonlySet<string>;
  nameOf: (id: string) => string;
  finding: FindingSummary | null;
  filters: FlowFilters;
  onFilter: (f: Partial<FlowFilters>) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const projectId = useProjectId();
  const open = filters.journeys === '1';
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 100 } } : null);
  const runItems = runs.data?.items ?? [];
  // A picked finding's journeys live in the run it was reported in.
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

  const agentName = (id: string | null | undefined) => agents.data?.find((a) => a.id === id)?.name ?? 'agent';
  const title = (sessionId: string) => {
    const j = jobOf(sessionId);
    const s = allSessions.find((x) => x.id === sessionId);
    return {
      title: `${agentName(j?.agent_id)} · session ${s?.index ?? '?'}`,
      sub: [j ? personaName(personas, j.persona_id) : null, j?.kind === 'repro' ? 'repro job' : null].filter(Boolean).join(' · '),
    };
  };
  let lanes = journeyLanes(steps, known, nameOf, title);
  if (finding) lanes = lanes.filter((l) => l.steps.some((s) => s.step_id === finding.reported_step_id));

  const agentOptions = [...new Set(jobs.map((j) => j.agent_id).filter((x): x is string => !!x))];
  const personaOptions = [...new Set(jobs.map((j) => j.persona_id))];
  const loading = runs.isLoading || detail.isLoading || stepQueries.some((q) => q.isLoading);
  const bodyId = 'agent-journeys-body';

  return (
    <section className="flow-section journeys" aria-labelledby="flow-journeys-title" data-testid="agent-journeys">
      <h2 id="flow-journeys-title" className="flow-section-title">
        <button
          type="button"
          className="flow-section-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onFilter({ journeys: open ? null : '1' })}
          data-testid="agent-journeys-toggle"
        >
          <span className="caret" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
          Agent journeys ({loading ? '…' : lanes.length})
        </button>
      </h2>
      {open && (
        <div id={bodyId}>
          <fieldset className="flow-filters">
            <legend className="sr-only">Filter agent journeys</legend>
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
            <span className="muted">
              {lanes.length} journey{lanes.length === 1 ? '' : 's'}
            </span>
          </fieldset>
          <div className="flow-lanes">
            {lanes.map((l) => (
              <JourneyLaneView
                key={l.id}
                id={l.id}
                title={l.title}
                sub={l.sub}
                track={{ steps: l.steps, loops: mergeLoops(l.loops) }}
                byId={byId}
                selectedId={selectedId}
                onSelect={onSelect}
              />
            ))}
            {!lanes.length && !loading && <Empty>No agent journeys for these filters yet.</Empty>}
          </div>
        </div>
      )}
    </section>
  );
}

function JourneyLaneView({
  id,
  title,
  sub,
  track,
  byId,
  selectedId,
  onSelect,
}: {
  id: string;
  title: string;
  sub: string;
  track: Track;
  byId: Map<string, Screen>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(true);
  const bodyId = `lane-body-${id.replace(/[^a-z0-9]/gi, '-')}`;
  const returns = track.loops.reduce((n, l) => n + l.count, 0);
  return (
    <section className="flow-lane journey" data-testid="flow-lane" data-lane={id} aria-label={title}>
      <div className="flow-lane-bar">
        <button type="button" className="flow-lane-head" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
          <span className="caret" aria-hidden>
            {open ? '▾' : '▸'}
          </span>
          <span className="badge neutral">journey</span>
          <span className="title">{title}</span>
          <span className="muted">
            {sub ? `${sub} · ` : ''}
            {track.steps.length} steps{returns ? ` · ${returns} return${returns === 1 ? '' : 's'}` : ''}
          </span>
        </button>
      </div>
      {open && (
        <div className="flow-lane-body" id={bodyId}>
          <TrackView id={bodyId} track={track} label={`Steps of ${title}`} byId={byId} selectedId={selectedId} onSelect={onSelect} />
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ one track

function TrackView({
  id,
  track,
  label,
  byId,
  selectedId,
  onSelect,
  ghost = false,
  onPath,
}: {
  id: string;
  track: Track;
  label: string;
  byId: Map<string, Screen>;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** Faded (the full journey behind a short path); steps where `onPath` holds stay bright. */
  ghost?: boolean;
  onPath?: (s: Track['steps'][number]) => boolean;
}) {
  const { loops, steps } = track;
  const levels = loopLevels(loops).map((l) => Math.min(l, MAX_LEVEL));
  const { shown, extra } = capLoops(loops, LOOP_CAP);
  const arcSpace = loops.length ? ARC_BASE + Math.max(...levels) * ARC_STEP + 22 : 12;
  const width = steps.length * (STEP_W + GAP) - GAP;
  const height = arcSpace + STEP_H + 8;
  const loopsInto = new Map<number, number>();
  for (const l of loops) loopsInto.set(l.to, (loopsInto.get(l.to) ?? 0) + l.count);
  const backFrom = new Map<number, MergedLoop>();
  for (const l of loops) backFrom.set(l.from, l);
  const cx = (i: number) => i * (STEP_W + GAP) + STEP_W / 2;
  const domId = id.replace(/[^a-z0-9-]/gi, '-');

  return (
    <div className={`flow-track-wrap ${ghost ? 'ghost' : ''}`}>
      <div className="flow-track" style={{ width, height }} data-testid={ghost ? 'flow-track-full' : 'flow-track'}>
        <svg className="flow-svg" width={width} height={height} aria-hidden>
          <defs>
            <marker id={`fwd-${domId}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0 L8,4 L0,8 z" className="flow-arrowhead" />
            </marker>
            <marker id={`loop-${domId}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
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
              markerEnd={`url(#fwd-${domId})`}
            />
          ))}
          {loops.map((l, i) => {
            const h = ARC_BASE + levels[i]! * ARC_STEP;
            const x1 = cx(l.from) + 10;
            const x2 = cx(l.to) - 10;
            const y = arcSpace - 2;
            const isExtra = !shown.has(l);
            return (
              <g
                key={`${l.from}-${l.to}`}
                className={`flow-loop ${isExtra ? 'extra' : ''}`}
                data-testid={ghost ? 'flow-behind-loop' : 'flow-loop'}
                data-count={l.count}
                data-extra={isExtra ? 'true' : undefined}
              >
                <path d={`M ${x1} ${y} C ${x1} ${y - h}, ${x2} ${y - h}, ${x2} ${y}`} markerEnd={`url(#loop-${domId})`} />
                <text x={(x1 + x2) / 2} y={y - h * 0.75 - 5} textAnchor="middle">
                  {loopText(l)}
                </text>
              </g>
            );
          })}
        </svg>
        <ol className="flow-steps" aria-label={label}>
          {steps.map((s, i) => {
            const screen = byId.get(s.screen_id);
            if (!screen) return null;
            const back = backFrom.get(i);
            const bright = !ghost || !!onPath?.(s);
            return (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
                key={i}
                className={`flow-step ${bright ? '' : 'faded'}`}
                style={{ left: i * (STEP_W + GAP), top: arcSpace, width: STEP_W }}
                data-on-path={ghost ? String(bright) : undefined}
              >
                <ScreenCard
                  screen={screen}
                  size="sm"
                  selected={screen.id === selectedId}
                  loops={loopsInto.get(i) ?? 0}
                  note={back ? `step ${i + 1} · ${loopText(back)}` : `step ${i + 1}`}
                  onSelect={(id) => onSelect(id)}
                  testId={ghost ? 'flow-behind-step' : 'flow-step'}
                />
              </li>
            );
          })}
        </ol>
      </div>
      {extra > 0 && (
        <p className="flow-more-loops muted" data-testid="flow-more-loops">
          +{extra} more loop{extra === 1 ? '' : 's'}: hover or focus the lane to show {extra === 1 ? 'it' : 'them'}
        </p>
      )}
    </div>
  );
}
