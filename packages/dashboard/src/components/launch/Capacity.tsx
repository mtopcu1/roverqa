// Slot squares: one square per agent slot. Running = accent, verifying = violet, this launch = highlighted,
// would wait = dashed, free = outline, kept for verification = violet outline. Shared by the sidebar strip and the
// Launch sheet's "Where" section, both fed by planLaunch() from @roverqa/shared (the dispatcher's own rules).
import { hostCapacity, type LaunchPlan, planLaunch, type SlotState } from '@roverqa/shared';
import { useProjectId, useQ } from '../../data/hooks.js';

const SQUARE_TITLE: Record<SlotState, string> = {
  running: 'running',
  verifying: 'verifying',
  launch: 'this launch',
  wait: 'would wait',
  free: 'free',
  reserved: 'kept free for verification',
};

/** At most this many squares per row; the rest is a "+N". */
const MAX_SQUARES = 24;

export function Squares({ squares, label }: { squares: readonly SlotState[]; label?: string }) {
  const shown = squares.slice(0, MAX_SQUARES);
  return (
    <span className="slot-squares" role="img" aria-label={label ?? squareSummary(squares)}>
      {shown.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: squares have no identity beyond their position
        <span key={i} className={`slot-sq ${s}`} title={SQUARE_TITLE[s]} />
      ))}
      {squares.length > shown.length && <span className="meta">+{squares.length - shown.length}</span>}
    </span>
  );
}

function squareSummary(squares: readonly SlotState[]): string {
  const n = new Map<SlotState, number>();
  for (const s of squares) n.set(s, (n.get(s) ?? 0) + 1);
  return [...n].map(([s, k]) => `${k} ${SQUARE_TITLE[s]}`).join(', ') || 'no slots';
}

export function SlotLegend({ reserve }: { reserve: boolean }) {
  const items: SlotState[] = ['running', 'verifying', 'launch', 'wait', 'free', ...(reserve ? (['reserved'] as const) : [])];
  return (
    <div className="slot-legend meta">
      {items.map((s) => (
        <span key={s} className="row">
          <span className={`slot-sq ${s}`} aria-hidden />
          {SQUARE_TITLE[s]}
        </span>
      ))}
    </div>
  );
}

/** Hosts and the project's reserve, live (host.updated patches the hosts list in place). */
export function useCapacity(agents: number, reserveOverride?: number): { plan: LaunchPlan | null; reserve: number; loading: boolean } {
  const projectId = useProjectId();
  const hosts = useQ('listHosts', {});
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const reserve = reserveOverride ?? project.data?.reserve_verification_slots ?? 0;
  const caps = (hosts.data ?? []).filter((h) => h.status !== 'revoked').map(hostCapacity);
  return { plan: hosts.data ? planLaunch(caps, agents, reserve) : null, reserve, loading: hosts.isLoading };
}

/** Sidebar: one square per slot of the hosts that count now (offline and degraded hosts can't take an agent). */
export function CapacityStrip() {
  const { plan } = useCapacity(0);
  if (!plan) return null;
  const squares = plan.slots
    .filter((s) => s.counted)
    .flatMap((s) => s.squares)
    .map((s): SlotState => (s === 'reserved' ? 'free' : s));
  return (
    <div className="capacity-strip" data-testid="capacity-strip">
      {squares.length > 0 && <Squares squares={squares} />}
      <span className="meta">{plan.capacity ? `${plan.free} of ${plan.capacity} free` : 'no agent slots online'}</span>
    </div>
  );
}
