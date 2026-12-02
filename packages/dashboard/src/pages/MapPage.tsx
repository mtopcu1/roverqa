import type { Screen, UncertainPair } from '@roverqa/shared';
import { type KeyboardEvent, useCallback, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { type FlowFilters, FlowsView } from '../components/map/FlowsView.js';
import { PairReview } from '../components/map/PairReview.js';
import { ScreenDetail } from '../components/map/ScreenDetail.js';
import { ScreenShots } from '../components/map/ScreenShots.js';
import { ScreensView } from '../components/map/ScreensView.js';
import { SplitGrid } from '../components/map/SplitGrid.js';
import { BlobImg, Card, Empty, ErrorNote, PageHead, QueryState } from '../components/ui.js';
import { screenLabel } from '../data/derive.js';
import { capitalize, relTime } from '../data/format.js';
import { useM, useNow, useProjectId, useQ } from '../data/hooks.js';

type View = 'screens' | 'flows';

const FLOW_PARAM: Record<keyof FlowFilters, string> = {
  run: 'run',
  agent: 'agent',
  persona: 'persona',
  finding: 'finding',
  status: 'fstatus',
  layer: 'flayer',
  repo: 'frepo',
  journeys: 'journeys',
};
const VIEWS: { id: View; label: string }[] = [
  { id: 'screens', label: 'Screens' },
  { id: 'flows', label: 'Flows' },
];

export function MapPage() {
  const projectId = useProjectId();
  const [params, setParams] = useSearchParams();
  const [allEdges, setAllEdges] = useState(false);
  /** The review pass: the open pairs when it started, and the slide to open at. */
  const [review, setReview] = useState<{ pairs: UncertainPair[]; start: number } | null>(null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const pairs = useQ('listUncertainPairs', projectId ? { params: { project_id: projectId }, query: { status: 'open' } } : null);
  const recompute = useM('recomputeMap');

  const screens = map.data?.screens ?? [];
  const transitions = map.data?.transitions ?? [];
  const openPairs = pairs.data ?? [];
  const selectedId = params.get('screen') ?? null;
  const view: View = params.get('view') === 'flows' ? 'flows' : 'screens';
  const filters: FlowFilters = {
    run: params.get('run'),
    agent: params.get('agent'),
    persona: params.get('persona'),
    finding: params.get('finding'),
    status: params.get('fstatus'),
    layer: params.get('flayer'),
    repo: params.get('frepo'),
    journeys: params.get('journeys'),
  };

  /** Update URL params, dropping empty ones (selection, view and flow filters live in the URL). */
  const patch = useCallback(
    (p: Record<string, string | null>) =>
      setParams((cur) => {
        const n = new URLSearchParams(cur);
        for (const [k, v] of Object.entries(p)) v ? n.set(k, v) : n.delete(k);
        return n;
      }),
    [setParams],
  );
  const select = useCallback((id: string | null) => patch({ screen: id, element: null, revisit: null }), [patch]);
  /** Flow filters → URL params (chip selections are prefixed so they don't clash with other pages' params). */
  const onFlowFilter = useCallback(
    (f: Partial<FlowFilters>) => {
      const p: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(f)) p[FLOW_PARAM[k as keyof FlowFilters]] = v ?? null;
      patch(p);
    },
    [patch],
  );

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const next = view === 'screens' ? 'flows' : 'screens';
    patch({ view: next === 'screens' ? null : next });
    document.getElementById(`map-tab-${next}`)?.focus();
  };

  const exportMap = () => {
    if (!map.data) return;
    const blob = new Blob([JSON.stringify(map.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `map-v${map.data.map_version}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const selected = screens.find((s) => s.id === selectedId) ?? null;
  const cardCount = screens.filter((s) => !s.identity_key.overlay).length;

  return (
    <>
      <PageHead
        title="Map"
        sub={
          map.data &&
          `${cardCount} screens · ${screens.length - cardCount} overlays · ${transitions.length} transitions · ${openPairs.length} pair${openPairs.length === 1 ? '' : 's'} need${openPairs.length === 1 ? 's' : ''} your review`
        }
        actions={
          // Matching and export need screens: none before the first run. Matching is control's: while the engine
          // derives the map, control can't re-run it.
          projectId &&
          screens.length > 0 && (
            <>
              {map.data?.derived_by !== 'engine' && (
                <RerunMatching pending={recompute.isPending} onClick={() => recompute.mutate({ params: { project_id: projectId } })} />
              )}
              <button type="button" className="btn" onClick={exportMap}>
                Export
              </button>
            </>
          )
        }
      />
      {/* Re-run matching answers 202 with the derivation; say what it did, or why control refused it. */}
      {recompute.error ? (
        <div className="notice danger" role="alert" data-testid="rematch-result">
          Re-run matching failed: {recompute.error instanceof Error ? recompute.error.message : String(recompute.error)}
        </div>
      ) : recompute.data ? (
        <div className="notice ok" role="status" data-testid="rematch-result">
          {recompute.data.finished_at
            ? `Matching done · map v${recompute.data.map_version}`
            : 'Matching started · the map updates when it finishes'}
        </div>
      ) : null}
      <QueryState q={[map, pairs]} what="the map">
        <div className="map-tabs" role="tablist" aria-label="Map views">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              id={`map-tab-${v.id}`}
              type="button"
              role="tab"
              className={`chip ${view === v.id ? 'active' : ''}`}
              aria-selected={view === v.id}
              aria-controls="map-view-panel"
              tabIndex={view === v.id ? 0 : -1}
              onKeyDown={onTabKey}
              onClick={() => patch({ view: v.id === 'screens' ? null : v.id })}
            >
              {v.label}
            </button>
          ))}
        </div>
        <SplitGrid className="map-grid" sideId="map-side">
          <Card className={`map-canvas ${view === 'flows' ? 'flows' : ''}`} testId="map-canvas">
            <div id="map-view-panel" role="tabpanel" aria-labelledby={`map-tab-${view}`} className="map-view-panel">
              {view === 'screens' && screens.length > 0 && (
                <ScreensView
                  screens={screens}
                  transitions={transitions}
                  openPairs={openPairs}
                  selectedId={selectedId}
                  allEdges={allEdges}
                  onSelect={select}
                />
              )}
              {view === 'flows' && screens.length > 0 && (
                <FlowsView screens={screens} selectedId={selectedId} filters={filters} onFilter={onFlowFilter} onSelect={select} />
              )}
              {!screens.length && !map.isLoading && <Empty>No screens yet. Start a run or code discovery.</Empty>}
            </div>
            <div className="map-legend" data-testid="map-legend">
              <span className="legend-item">
                <span className="dot" /> visited
              </span>
              <span className="legend-item">
                <span className="dot warn" /> needs review / never visited
              </span>
              <span className="muted">number = visits</span>
              {view === 'screens' ? (
                <>
                  <span className="legend-item">
                    <span className="legend-edge return" /> other routes (hover a screen)
                  </span>
                  <button
                    type="button"
                    className={`chip ${allEdges ? 'active' : ''}`}
                    style={{ height: 22 }}
                    aria-pressed={allEdges}
                    onClick={() => setAllEdges((v) => !v)}
                  >
                    All transitions
                  </button>
                </>
              ) : (
                <span className="legend-item">
                  <span className="legend-loop" aria-hidden>
                    ↺
                  </span>{' '}
                  loop: back to a screen already in the flow
                </span>
              )}
            </div>
          </Card>
          <div className="map-side" id="map-side">
            {selected ? (
              <ScreenDetail key={selected.id} screen={selected} overview={<ScreenPanel screen={selected} screens={screens} />} />
            ) : (
              <Card title="Screen">Select a screen on the map to see its details.</Card>
            )}
            <ReviewList pairs={openPairs} screens={screens} onOpen={(start) => setReview({ pairs: openPairs, start })} />
          </div>
        </SplitGrid>
      </QueryState>
      {review && <PairReview pairs={review.pairs} screens={screens} start={review.start} onClose={() => setReview(null)} />}
    </>
  );
}

function RerunMatching({ pending, onClick }: { pending: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn" disabled={pending} onClick={onClick}>
      {pending ? 'Matching…' : 'Re-run matching'}
    </button>
  );
}

function ScreenPanel({ screen, screens }: { screen: Screen; screens: Screen[] }) {
  const projectId = useProjectId();
  const now = useNow(10_000);
  const detail = useQ('getScreen', { params: { screen_id: screen.id } });
  const correct = useM('createCorrection');
  const [mode, setMode] = useState<'none' | 'rename' | 'merge' | 'split' | 'steps'>('none');
  const [shots, setShots] = useState(false);
  const [name, setName] = useState(screen.name);
  const [splitSel, setSplitSel] = useState<Set<string>>(new Set());
  const [splitName, setSplitName] = useState('');
  const d = detail.data;
  const anchor = screen.canonical_observation_id ?? d?.observations[0]?.observation.id ?? null;
  const k = screen.identity_key;
  // Same page with other data (e.g. the board filtered to another project): distinct headings of its observations.
  const variants = [
    ...new Set((d?.observations ?? []).map((v) => v.observation.description.title?.trim()).filter((t): t is string => !!t)),
  ];

  const submit = (change: Parameters<typeof correct.mutate>[0]['body']) => {
    if (!projectId || !change) return;
    correct.mutate({ params: { project_id: projectId }, body: change }, { onSuccess: () => setMode('none') });
  };

  return (
    <Card testId="screen-panel">
      <div className="row" style={{ marginBottom: 12 }}>
        {mode === 'rename' ? (
          <form
            className="row"
            style={{ flex: 1 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (anchor && name.trim())
                submit({ kind: 'rename', anchor_observation_id: anchor, name: name.trim(), screen_id_at_time: screen.id });
            }}
          >
            <input className="input" style={{ flex: 1 }} value={name} onChange={(e) => setName(e.target.value)} aria-label="Screen name" />
            <button type="submit" className="btn sm primary">
              Save
            </button>
            <button type="button" className="btn sm" onClick={() => setMode('none')}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            <strong style={{ fontSize: 16, fontWeight: 600, flex: 1 }}>{screen.name}</strong>
            <button
              type="button"
              className="btn sm"
              disabled={!anchor}
              onClick={() => {
                setName(screen.name);
                setMode('rename');
              }}
            >
              Rename
            </button>
          </>
        )}
      </div>
      <button
        type="button"
        className="thumb-open"
        disabled={!d?.observations.length}
        onClick={() => setShots(true)}
        aria-label={`Open the ${d?.observations.length ?? ''} screenshots of ${screen.name}`}
        data-testid="screen-thumb"
      >
        <BlobImg image={screen.thumbnail} alt={`Thumbnail of ${screen.name}`} style={{ width: '100%', height: 150 }} />
        {!!d?.observations.length && <span className="thumb-count">{d.observations.length} screenshots</span>}
      </button>
      {shots && d && <ScreenShots screen={screen} observations={d.observations} onClose={() => setShots(false)} />}
      <div className="stats">
        <div>
          <div className="k">Visits</div>
          <div className="v">{screen.visit_count}</div>
        </div>
        <div>
          <div className="k">Routes in</div>
          <div className="v">{d ? d.incoming.length : '…'}</div>
        </div>
        <div>
          <div className="k">Last seen</div>
          <div className="v">{relTime(screen.last_seen_at, now)}</div>
        </div>
        {d && d.finding_ids.length > 0 && (
          <div>
            <div className="k">Findings</div>
            <div className="v">
              <Link to={`/findings/${d.finding_ids[0]}`} className="c-warn">
                {d.finding_ids.length}
              </Link>
            </div>
          </div>
        )}
      </div>
      {variants.length > 1 && (
        <div className="meta variant-note" data-testid="variant-note" style={{ marginBottom: 6 }}>
          Seen in {variants.length} variants (filter or query): {variants.slice(0, 4).join(', ')}
          {variants.length > 4 ? ', …' : ''}
        </div>
      )}
      <div className="meta" style={{ marginBottom: 10 }}>
        {screenLabel(screen).full} · area: {capitalize(k.area)} · kind: {k.kind}
        {k.overlay ? ` · overlay: ${capitalize(k.overlay)}` : ''}
        {screen.has_unseen_scroll ? ' · unscrolled parts' : ''}
        {screen.seed_only ? ' · from code discovery' : ''}
      </div>
      <div className="row">
        <button
          type="button"
          className={`btn sm ${mode === 'merge' ? 'primary' : ''}`}
          onClick={() => setMode(mode === 'merge' ? 'none' : 'merge')}
        >
          Merge with…
        </button>
        <button
          type="button"
          className={`btn sm ${mode === 'split' ? 'primary' : ''}`}
          onClick={() => setMode(mode === 'split' ? 'none' : 'split')}
        >
          Split
        </button>
        <button
          type="button"
          className={`btn sm ${mode === 'steps' ? 'primary' : ''}`}
          onClick={() => setMode(mode === 'steps' ? 'none' : 'steps')}
        >
          Show steps
        </button>
      </div>
      <ErrorNote error={correct.error} />

      {mode === 'merge' && (
        <div className="sep-list" style={{ marginTop: 12, maxHeight: 220, overflow: 'auto' }}>
          {screens
            .filter((s) => s.id !== screen.id && s.canonical_observation_id)
            .map((s) => (
              <button
                type="button"
                key={s.id}
                className="row"
                style={{ width: '100%', background: 'none', border: 'none', padding: '8px 0', cursor: 'pointer', textAlign: 'left' }}
                onClick={() =>
                  anchor &&
                  submit({
                    kind: 'merge',
                    anchor_observation_ids: [anchor, s.canonical_observation_id!],
                    name: screen.name,
                    screen_ids_at_time: [screen.id, s.id],
                  })
                }
              >
                <span style={{ flex: 1 }}>{s.name}</span>
                <span className="meta">{s.visit_count} visits</span>
              </button>
            ))}
        </div>
      )}

      {mode === 'split' && d && (
        <div style={{ marginTop: 12 }}>
          <div className="meta" style={{ marginBottom: 8 }}>
            Pick the observations that belong to a different screen.
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, maxHeight: 180, overflow: 'auto' }}>
            {d.observations.map((v) => {
              const on = splitSel.has(v.observation.id);
              return (
                <button
                  type="button"
                  key={v.observation.id}
                  onClick={() =>
                    setSplitSel((cur) => {
                      const n = new Set(cur);
                      on ? n.delete(v.observation.id) : n.add(v.observation.id);
                      return n;
                    })
                  }
                  style={{
                    padding: 0,
                    border: `2px solid ${on ? 'var(--accent-default)' : 'transparent'}`,
                    borderRadius: 6,
                    background: 'none',
                    cursor: 'pointer',
                  }}
                  title={v.observation.canonical_text}
                >
                  <BlobImg image={v.observation.image} alt="Observation" style={{ width: '100%', height: 40 }} />
                </button>
              );
            })}
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <input
              className="input"
              style={{ flex: 1 }}
              placeholder="Name of the new screen"
              value={splitName}
              onChange={(e) => setSplitName(e.target.value)}
            />
            <button
              type="button"
              className="btn sm primary"
              disabled={!splitSel.size || splitSel.size === d.observations.length}
              onClick={() => {
                const moved = [...splitSel];
                const rest = d.observations.map((v) => v.observation.id).filter((x) => !splitSel.has(x));
                submit({
                  kind: 'split',
                  groups: [rest, moved],
                  names: [screen.name, splitName.trim() || `${screen.name} (split)`],
                  screen_id_at_time: screen.id,
                });
                setSplitSel(new Set());
              }}
            >
              Split {splitSel.size || ''}
            </button>
          </div>
        </div>
      )}

      {mode === 'steps' && d && (
        <div className="sep-list" style={{ marginTop: 12, maxHeight: 220, overflow: 'auto' }}>
          {[...d.observations]
            .sort((a, b) => b.observation.captured_at.localeCompare(a.observation.captured_at))
            .slice(0, 30)
            .map((v) => (
              <Link
                key={v.observation.id}
                to={`/runs?session=${v.observation.session_id}&step=${v.observation.step_id}`}
                className="row"
                style={{ padding: '6px 0' }}
              >
                <BlobImg image={v.observation.image} alt="Observation" style={{ width: 48, height: 28 }} />
                <span style={{ flex: 1 }}>{v.observation.source.replace('_', ' ')}</span>
                <span className="meta">{relTime(v.observation.captured_at, now)}</span>
              </Link>
            ))}
        </div>
      )}
    </Card>
  );
}

function ReviewList({ pairs, screens, onOpen }: { pairs: UncertainPair[]; screens: Screen[]; onOpen: (index: number) => void }) {
  return (
    <Card
      title="Needs review · are these the same screen?"
      right={
        pairs.length > 0 && (
          <button type="button" className="btn sm primary" onClick={() => onOpen(0)} data-testid="review-all">
            Review all ({pairs.length})
          </button>
        )
      }
      style={{ flex: 1, overflow: 'auto' }}
      testId="review-list"
    >
      <div className="sep-list" style={{ borderTop: '1px solid var(--border-default)' }}>
        {pairs.map((p, i) => (
          <PairRow key={p.id} pair={p} screens={screens} onOpen={() => onOpen(i)} />
        ))}
        {!pairs.length && <Empty>Nothing to review.</Empty>}
      </div>
    </Card>
  );
}

function PairRow({ pair, screens, onOpen }: { pair: UncertainPair; screens: Screen[]; onOpen: () => void }) {
  const resolve = useM('resolveUncertainPair');
  const assigned = useQ('getScreen', { params: { screen_id: pair.assigned_screen_id } });
  const obs = assigned.data?.observations.find((v) => v.observation.id === pair.observation_id)?.observation;
  const candidate = screens.find((s) => s.id === pair.candidate_screen_id);
  const assignedScreen = screens.find((s) => s.id === pair.assigned_screen_id);
  const k = obs?.identity_key;
  return (
    <div className="pair" data-testid="review-pair">
      <button
        type="button"
        className="pair-top"
        onClick={onOpen}
        aria-label={`Compare ${candidate?.name ?? 'the known screen'} with the observation now on ${assignedScreen?.name ?? 'a new screen'}`}
      >
        <BlobImg image={candidate?.thumbnail} alt={`Candidate ${candidate?.name ?? ''}`} />
        <BlobImg image={obs?.image} alt="Observation under review" />
        <span className="txt">
          <span className="name">{candidate?.name ?? pair.candidate_screen_id}</span>
          <span className="meta" style={{ fontSize: 11 }}>
            vs {assignedScreen?.name ?? 'new screen'}
            {k?.overlay ? ` · ${k.overlay}` : ''} · sim {pair.similarity.toFixed(3)}
          </span>
        </span>
      </button>
      <div className="row">
        <button
          type="button"
          className="btn sm"
          disabled={resolve.isPending}
          onClick={() => resolve.mutate({ params: { pair_id: pair.id }, body: { same: true } })}
        >
          Same screen
        </button>
        <button
          type="button"
          className="btn sm"
          disabled={resolve.isPending}
          onClick={() => resolve.mutate({ params: { pair_id: pair.id }, body: { same: false } })}
        >
          Different
        </button>
      </div>
      <ErrorNote error={resolve.error} />
    </div>
  );
}
