// Screens view: one card per distinct screen, a swimlane per area, hierarchy = how each screen was first reached.
// Overlays are badges on their parent card. Hovering, focusing or selecting a card shows every edge into and out of
// it; returns to a screen already on the map are thin edges to its card, never new nodes.
import type { Screen, Transition, UncertainPair } from '@roverqa/shared';
import { Background, type Edge, Handle, type Node, type NodeProps, Position, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useMemo, useState } from 'react';
import { foldTransitions, layoutScreens, overlayParents, screenFlags } from '../../data/derive.js';
import { cardHeight, ScreenCard } from './ScreenCard.js';

const COL_W = 236;
const LABEL_W = 108;

type ScreenNodeData = {
  screen: Screen;
  overlays: Screen[];
  review: boolean;
  unvisited: boolean;
  selected: boolean;
  related: boolean;
  onSelect: (id: string) => void;
  onFocusChange: (id: string | null) => void;
};
type LaneNodeData = { label: string; count: number };
type ScreenNode = Node<ScreenNodeData, 'screen'>;
type LaneNode = Node<LaneNodeData, 'lane'>;

function ScreenNodeView({ data }: NodeProps<ScreenNode>) {
  return (
    <>
      <Handle type="target" position={Position.Left} />
      <ScreenCard {...data} />
      <Handle type="source" position={Position.Right} />
    </>
  );
}

function LaneNodeView({ data }: NodeProps<LaneNode>) {
  return (
    <div className="area-lane" data-testid="area-lane">
      <div className="area-lane-head">
        {data.label} <span className="muted">{data.count}</span>
      </div>
    </div>
  );
}

const nodeTypes = { screen: ScreenNodeView, lane: LaneNodeView };

export function ScreensView({
  screens,
  transitions,
  openPairs,
  selectedId,
  allEdges,
  onSelect,
}: {
  screens: Screen[];
  transitions: Transition[];
  openPairs: UncertainPair[];
  selectedId: string | null;
  allEdges: boolean;
  onSelect: (id: string | null) => void;
}) {
  const [hoverId, setHoverId] = useState<string | null>(null);
  const parents = useMemo(() => overlayParents(screens, transitions), [screens, transitions]);
  const cards = useMemo(() => screens.filter((s) => !parents.has(s.id)), [screens, parents]);
  const overlaysOf = useMemo(() => {
    const m = new Map<string, Screen[]>();
    for (const s of screens) {
      const p = parents.get(s.id);
      if (p)
        m.set(
          p,
          [...(m.get(p) ?? []), s].sort((a, b) => b.visit_count - a.visit_count),
        );
    }
    return m;
  }, [screens, parents]);
  const edges = useMemo(() => foldTransitions(transitions, parents), [transitions, parents]);
  const layout = useMemo(() => {
    const heights = new Map(cards.map((s) => [s.id, cardHeight(overlaysOf.get(s.id)?.length ?? 0)]));
    return layoutScreens(cards, edges, { colWidth: COL_W, labelWidth: LABEL_W, heights });
  }, [cards, edges, overlaysOf]);

  // The card in focus: hovered/focused first, else the selection (an overlay selects its parent card).
  const selectedCard = selectedId ? (parents.get(selectedId) ?? selectedId) : null;
  const focus = hoverId ?? selectedCard;
  // Cards mark the selection's neighbours only: rebuilding every node on hover would re-render them under a
  // pressed mouse button and swallow the click. Hover highlights edges, which are cheap to rebuild.
  const related = useMemo(() => {
    const r = new Set<string>();
    if (!selectedCard) return r;
    for (const e of edges) {
      if (e.from === selectedCard) r.add(e.to);
      if (e.to === selectedCard) r.add(e.from);
    }
    return r;
  }, [edges, selectedCard]);

  const nodes: (ScreenNode | LaneNode)[] = useMemo(() => {
    const lanes: LaneNode[] = layout.areas.map((a) => ({
      id: `lane:${a.area}`,
      type: 'lane',
      position: { x: 0, y: a.y },
      data: { label: a.label, count: cards.filter((s) => s.identity_key.area === a.area).length },
      style: { width: layout.width, height: a.height },
      selectable: false,
      draggable: false,
      focusable: false,
      zIndex: -1,
    }));
    const screenNodes: ScreenNode[] = cards.map((s) => ({
      id: s.id,
      type: 'screen',
      position: layout.positions.get(s.id) ?? { x: 0, y: 0 },
      focusable: false,
      data: {
        screen: s,
        overlays: overlaysOf.get(s.id) ?? [],
        ...screenFlags(s, openPairs),
        selected: s.id === selectedCard,
        related: related.has(s.id),
        onSelect: (id) => onSelect(id),
        onFocusChange: setHoverId,
      },
    }));
    return [...lanes, ...screenNodes];
  }, [layout, cards, overlaysOf, openPairs, selectedCard, related, onSelect]);

  const rfEdges: Edge[] = useMemo(
    () =>
      edges
        .filter((e) => allEdges || layout.treeEdges.has(e.id) || (focus && (e.from === focus || e.to === focus)))
        .map((e) => {
          const tree = layout.treeEdges.has(e.id);
          const touches = !!focus && (e.from === focus || e.to === focus);
          const cls = ['map-edge', tree ? 'tree' : 'return', touches && 'hot', focus && !touches && 'dim', e.nondeterministic && 'nondet']
            .filter(Boolean)
            .join(' ');
          return {
            id: e.id,
            source: e.from,
            target: e.to,
            className: cls,
            animated: false,
            interactionWidth: 0,
            selectable: false,
            focusable: false,
          };
        }),
    [edges, layout, allEdges, focus],
  );

  return (
    <ReactFlow
      nodes={nodes}
      edges={rfEdges}
      nodeTypes={nodeTypes}
      fitView
      fitViewOptions={{ padding: '24px', maxZoom: 1 }}
      minZoom={0.3}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      onPaneClick={() => onSelect(null)}
    >
      <Background gap={24} size={1} color="var(--bg-raised)" />
    </ReactFlow>
  );
}
