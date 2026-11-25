import type { Screen, UncertainPair } from '@roverqa/shared';
import { Background, type Edge, Handle, type Node, type NodeProps, Position, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { BlobImg, Card, Empty, ErrorNote, PageHead } from '../components/ui.js';
import { layoutMap, screenFlags } from '../data/derive.js';
import { capitalize, relTime } from '../data/format.js';
import { useM, useNow, useProjectId, useQ } from '../data/hooks.js';

type ScreenNodeData = { screen: Screen; review: boolean; unvisited: boolean; selected: boolean };
type ScreenNode = Node<ScreenNodeData, 'screen'>;

function ScreenNodeView({ data }: NodeProps<ScreenNode>) {
  const { screen, review, unvisited, selected } = data;
  return (
    <div
      className={`screen-node ${review ? 'review' : ''} ${unvisited ? 'unvisited' : ''} ${selected ? 'selected' : ''}`}
      data-testid="map-node"
      title={screen.name}
    >
      <Handle type="target" position={Position.Left} />
      <span className={`dot ${review || unvisited ? 'warn' : ''}`} />
      <span className="name">{screen.name}</span>
      <span className="count">{screen.visit_count}</span>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { screen: ScreenNodeView };

export function MapPage() {
  const projectId = useProjectId();
  const [params, setParams] = useSearchParams();
  const [allEdges, setAllEdges] = useState(false);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const pairs = useQ('listUncertainPairs', projectId ? { params: { project_id: projectId }, query: { status: 'open' } } : null);
  const recompute = useM('recomputeMap', ['getMap', 'getScreen', 'listUncertainPairs']);

  const screens = map.data?.screens ?? [];
  const transitions = map.data?.transitions ?? [];
  const openPairs = pairs.data ?? [];
  const selectedId = params.get('screen') ?? null;

  const layout = useMemo(() => layoutMap(screens, transitions), [screens, transitions]);
  const nodes: ScreenNode[] = useMemo(
    () =>
      screens.map((s) => ({
        id: s.id,
        type: 'screen',
        position: layout.positions.get(s.id) ?? { x: 0, y: 0 },
        data: { screen: s, ...screenFlags(s, openPairs), selected: s.id === selectedId },
      })),
    [screens, layout, openPairs, selectedId],
  );
  const edges: Edge[] = useMemo(
    () =>
      transitions
        .filter((t) => t.from_screen_id !== t.to_screen_id && (allEdges || layout.treeEdges.has(t.id)))
        .map((t) => ({
          id: t.id,
          source: t.from_screen_id,
          target: t.to_screen_id,
          style: t.nondeterministic ? { stroke: 'var(--status-danger)' } : undefined,
          animated: false,
        })),
    [transitions, layout, allEdges],
  );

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

  return (
    <>
      <PageHead
        title="Map"
        sub={`${screens.length} screens · ${transitions.length} transitions · ${openPairs.length} pair${openPairs.length === 1 ? '' : 's'} need${openPairs.length === 1 ? 's' : ''} your review`}
        actions={
          <>
            <button
              type="button"
              className="btn"
              disabled={!projectId || recompute.isPending}
              onClick={() => projectId && recompute.mutate({ params: { project_id: projectId } })}
            >
              {recompute.isPending ? 'Matching…' : 'Re-run matching'}
            </button>
            <button type="button" className="btn" disabled={!map.data} onClick={exportMap}>
              Export
            </button>
          </>
        }
      />
      <ErrorNote error={map.error} />
      <div className="map-grid">
        <Card className="map-canvas" testId="map-canvas">
          {screens.length > 0 && (
            <ReactFlow
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              fitView
              fitViewOptions={{ padding: '24px', maxZoom: 1 }}
              minZoom={0.3}
              maxZoom={1.5}
              nodesDraggable={false}
              nodesConnectable={false}
              onNodeClick={(_, n) => setParams({ screen: n.id })}
              onPaneClick={() => setParams({})}
            >
              <Background gap={24} size={1} color="var(--bg-raised)" />
            </ReactFlow>
          )}
          {!screens.length && !map.isLoading && <Empty>No screens yet. Start a run or code discovery.</Empty>}
          <div className="map-legend">
            <span className="legend-item">
              <span className="dot" /> visited
            </span>
            <span className="legend-item">
              <span className="dot warn" /> needs review / never visited
            </span>
            <span className="muted">number = visits</span>
            <button
              type="button"
              className={`chip ${allEdges ? 'active' : ''}`}
              style={{ height: 22 }}
              onClick={() => setAllEdges((v) => !v)}
            >
              All transitions
            </button>
          </div>
        </Card>
        <div className="map-side">
          {selected ? (
            <ScreenPanel screen={selected} screens={screens} />
          ) : (
            <Card title="Screen">Select a screen on the map to see its details.</Card>
          )}
          <ReviewList pairs={openPairs} screens={screens} />
        </div>
      </div>
    </>
  );
}

function ScreenPanel({ screen, screens }: { screen: Screen; screens: Screen[] }) {
  const projectId = useProjectId();
  const now = useNow(10_000);
  const detail = useQ('getScreen', { params: { screen_id: screen.id } });
  const correct = useM('createCorrection', ['getMap', 'getScreen', 'listCorrections']);
  const [mode, setMode] = useState<'none' | 'rename' | 'merge' | 'split' | 'steps'>('none');
  const [name, setName] = useState(screen.name);
  const [splitSel, setSplitSel] = useState<Set<string>>(new Set());
  const [splitName, setSplitName] = useState('');
  const d = detail.data;
  const anchor = screen.canonical_observation_id ?? d?.observations[0]?.observation.id ?? null;
  const k = screen.identity_key;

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
      <BlobImg image={screen.thumbnail} alt={`Thumbnail of ${screen.name}`} style={{ width: '100%', height: 150 }} />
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
      <div className="meta" style={{ marginBottom: 10 }}>
        area: {capitalize(k.area)} · kind: {k.kind}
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

function ReviewList({ pairs, screens }: { pairs: UncertainPair[]; screens: Screen[] }) {
  return (
    <Card title="Needs review · are these the same screen?" style={{ flex: 1, overflow: 'auto' }} testId="review-list">
      <div className="sep-list" style={{ borderTop: '1px solid var(--border-default)' }}>
        {pairs.map((p) => (
          <PairRow key={p.id} pair={p} screens={screens} />
        ))}
        {!pairs.length && <Empty>Nothing to review.</Empty>}
      </div>
    </Card>
  );
}

function PairRow({ pair, screens }: { pair: UncertainPair; screens: Screen[] }) {
  const resolve = useM('resolveUncertainPair', ['listUncertainPairs', 'getMap', 'getScreen']);
  const assigned = useQ('getScreen', { params: { screen_id: pair.assigned_screen_id } });
  const obs = assigned.data?.observations.find((v) => v.observation.id === pair.observation_id)?.observation;
  const candidate = screens.find((s) => s.id === pair.candidate_screen_id);
  const assignedScreen = screens.find((s) => s.id === pair.assigned_screen_id);
  const k = obs?.identity_key;
  return (
    <div className="pair">
      <div className="pair-top">
        <BlobImg image={candidate?.thumbnail} alt={`Candidate ${candidate?.name ?? ''}`} />
        <BlobImg image={obs?.image} alt="Observation under review" />
        <div className="txt">
          <div>{candidate?.name ?? pair.candidate_screen_id}</div>
          <div className="meta" style={{ fontSize: 11 }}>
            vs {assignedScreen?.name ?? 'new screen'}
            {k?.overlay ? ` · ${k.overlay}` : ''} · sim {pair.similarity.toFixed(3)}
          </div>
        </div>
      </div>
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
    </div>
  );
}
