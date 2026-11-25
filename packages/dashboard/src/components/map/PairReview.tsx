// "Review all": the shared viewer in compare mode, one slide per uncertain pair. Left: the known screen; right: the
// observation under review. Same / Different / Skip run resolveUncertainPair, Undo (Z) re-opens the pair. The pair list
// is frozen when the review opens, so resolving (which drops a pair from the open list) never shifts the slides.
import type { Screen, ScreenObservation, UncertainPair } from '@roverqa/shared';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { relTime } from '../../data/format.js';
import { qk, useApi, useNow, useQ } from '../../data/hooks.js';
import { Viewer, type ViewerAction, type ViewerSlide } from '../viewer/Viewer.js';
import { type Decision, decide, type PairCall, type ReviewEntry, reviewCounts, undo } from './review.js';

const ACTIONS: ViewerAction[] = [
  { id: 'different', label: 'Different screen', shortcut: 'ArrowLeft', tone: 'info', swipe: 'left' },
  { id: 'skip', label: 'Skip', shortcut: 'ArrowDown', tone: 'neutral', swipe: 'up' },
  { id: 'same', label: 'Same screen', shortcut: 'ArrowRight', tone: 'accent', swipe: 'right' },
];

const DECISION_LABEL: Record<Decision, { text: string; tone: string }> = {
  same: { text: 'Marked same', tone: 'accent' },
  different: { text: 'Marked different', tone: 'info' },
  skip: { text: 'Skipped', tone: 'warn' },
};

export interface PairReviewProps {
  pairs: readonly UncertainPair[];
  screens: readonly Screen[];
  /** Slide to open at (a pair clicked in the side list). */
  start?: number;
  onClose: () => void;
  /** Slide-out time of the viewer; 0 in tests. */
  transitionMs?: number;
}

export function PairReview({ pairs: initial, screens, start = 0, onClose, transitionMs }: PairReviewProps) {
  const api = useApi();
  const qc = useQueryClient();
  const now = useNow(30_000);
  // Frozen at open: resolving drops pairs from the open list and merges screens away.
  const [pairs] = useState(() => [...initial]);
  const [known] = useState(() => new Map(screens.map((s) => [s.id, s])));
  const [index, setIndex] = useState(() => Math.min(Math.max(0, start), Math.max(0, initial.length - 1)));
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [history, setHistory] = useState<ReviewEntry[]>([]);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());

  // The observation under review lives in its assigned screen's detail. Kept once found: a "same" merges that screen
  // away, and later refetches would no longer return it.
  const assignedIds = [...new Set(pairs.map((p) => p.assigned_screen_id))];
  const details = useQueries({
    queries: assignedIds.map((id) => ({
      queryKey: qk('getScreen', { params: { screen_id: id } }),
      queryFn: () => api.call('getScreen', { params: { screen_id: id } }),
      retry: false,
    })),
  });
  const seen = useRef(new Map<string, ScreenObservation>());
  for (const d of details) for (const v of d.data?.observations ?? []) seen.current.set(v.observation.id, v.observation);

  /** Runs server calls one after another (a re-decision is reopen → resolve), then refreshes the map. */
  const sync = (pairId: string, calls: PairCall[]) => {
    if (!calls.length) return;
    queue.current = queue.current
      .then(async () => {
        for (const c of calls) {
          if (c === 'reopen') await api.call('reopenUncertainPair', { params: { pair_id: pairId } });
          else await api.call('resolveUncertainPair', { params: { pair_id: pairId }, body: { same: c === 'same' } });
        }
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        for (const op of ['listUncertainPairs', 'getMap', 'getScreen', 'listCorrections'] as const)
          qc.invalidateQueries({ queryKey: [op] });
      });
  };

  const last = pairs.length - 1;
  const onDecision = (pairId: string, to: Decision, at: number) => {
    const r = decide(decisions, pairId, to, at);
    setDecisions(r.decisions);
    setHistory((h) => [...h, r.entry]);
    sync(pairId, r.calls);
    if (at >= last) setDone(true);
  };

  const onUndo = () => {
    const entry = history.at(-1);
    if (!entry) return;
    const r = undo(decisions, entry);
    setDecisions(r.decisions);
    setHistory((h) => h.slice(0, -1));
    sync(entry.pairId, r.calls);
    setIndex(entry.index);
    setDone(false);
  };

  // S skips too (↓ is the button's shortcut). The viewer leaves unbound letters alone.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || (e.key !== 's' && e.key !== 'S')) return;
    const p = pairs[index];
    if (done || !p) return;
    e.preventDefault();
    onDecision(p.id, 'skip', index);
    if (index < last) setIndex(index + 1);
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  if (!pairs.length) return null;
  if (done)
    return (
      <ReviewSummary counts={reviewCounts(pairs, decisions)} error={error} onUndo={history.length ? onUndo : undefined} onClose={onClose} />
    );

  const slides: ViewerSlide[] = pairs.map((p, i) => {
    const cand = known.get(p.candidate_screen_id);
    const assigned = known.get(p.assigned_screen_id);
    const obs = seen.current.get(p.observation_id);
    const overlay = obs?.identity_key.overlay;
    const d = decisions[p.id];
    return {
      key: p.id,
      counter: `Pair ${i + 1} of ${pairs.length}`,
      compare: [
        {
          src: cand?.thumbnail ? api.blobUrl(cand.thumbnail.sha256) : '',
          alt: `Known screen ${cand?.name ?? ''}`,
          label: `Known screen: ${cand?.name ?? p.candidate_screen_id} · ${cand?.visit_count ?? 0} visits`,
          width: cand?.thumbnail?.width,
          height: cand?.thumbnail?.height,
        },
        {
          src: obs ? api.blobUrl(obs.image.sha256) : '',
          alt: 'Observation under review',
          label: `Under review${overlay ? ` · + ${overlay}` : ''} · now on ${assigned?.name ?? 'a new screen'}`,
          width: obs?.image.width,
          height: obs?.image.height,
        },
      ],
      caption: (
        <span data-testid="review-caption">
          Same screen as <strong>{cand?.name ?? p.candidate_screen_id}</strong>?
          {d && (
            <span className={`badge ${DECISION_LABEL[d].tone}`} style={{ marginLeft: 8 }} data-testid="review-decision">
              {DECISION_LABEL[d].text}
            </span>
          )}
        </span>
      ),
      meta: (
        <>
          <PairMeta pair={p} obs={obs} now={now} />
          {error && (
            <span className="c-danger" role="alert">
              {' '}
              · Couldn't save: {error}
            </span>
          )}
        </>
      ),
    };
  });

  return (
    <Viewer
      label="Review uncertain screen matches"
      slides={slides}
      index={index}
      onIndex={setIndex}
      onClose={onClose}
      actions={ACTIONS}
      onAction={(slide, action, at) => onDecision(slide.key, action.id as Decision, at)}
      onUndo={onUndo}
      canUndo={history.length > 0}
      transitionMs={transitionMs}
    />
  );
}

/** Similarity, the agent and run that saw it, and when. */
function PairMeta({ pair, obs, now }: { pair: UncertainPair; obs: ScreenObservation | undefined; now: number }) {
  const step = useQ('getStep', obs ? { params: { step_id: obs.step_id } } : null);
  const job = useQ('getJob', step.data ? { params: { job_id: step.data.job_id } } : null);
  const agents = useQ('listAgents', {});
  const agent = agents.data?.find((a) => a.id === job.data?.agent_id)?.name;
  const parts = [
    `similarity ${pair.similarity.toFixed(3)}`,
    agent,
    step.data?.run_id ? `run ${step.data.run_id}` : step.data ? 'repro' : null,
    relTime(obs?.captured_at ?? pair.created_at, now),
  ].filter(Boolean);
  return <span data-testid="review-meta">{parts.join(' · ')}</span>;
}

/** End of the pass: counts, undo of the last decision, done. */
function ReviewSummary({
  counts,
  error,
  onUndo,
  onClose,
}: {
  counts: ReturnType<typeof reviewCounts>;
  error: string | null;
  onUndo?: () => void;
  onClose: () => void;
}) {
  const doneBtn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    doneBtn.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'Tab') {
      // Modal: Tab cycles through the dialog's buttons.
      const els = [...(box.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])];
      if (!els.length) return;
      const i = els.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      els[(i + (e.shiftKey ? -1 : 1) + els.length) % els.length]!.focus();
    } else if ((e.key === 'z' || e.key === 'Z') && onUndo) {
      e.preventDefault();
      onUndo();
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
  const rows: [string, number, string][] = [
    ['Same screen', counts.same, 'accent'],
    ['Different screen', counts.different, 'info'],
    ['Skipped', counts.skipped, 'warn'],
  ];
  if (counts.open) rows.push(['Not reviewed', counts.open, 'neutral']);
  return (
    <div className="modal-backdrop">
      <div
        ref={box}
        className="modal review-summary"
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-summary-title"
        data-testid="review-summary"
      >
        <header className="modal-head">
          <h2 id="review-summary-title">All reviewed</h2>
        </header>
        <dl className="review-counts">
          {rows.map(([label, n, tone]) => (
            <div key={label} data-testid={`review-count-${label.split(' ')[0]!.toLowerCase()}`}>
              <dt>
                <span className={`badge ${tone}`}>{label}</span>
              </dt>
              <dd>{n}</dd>
            </div>
          ))}
        </dl>
        {error && (
          <p className="c-danger" role="alert">
            Couldn't save the last decision: {error}
          </p>
        )}
        <footer className="modal-foot">
          {onUndo && (
            <button type="button" className="btn" onClick={onUndo} aria-keyshortcuts="Z">
              Undo last <kbd>Z</kbd>
            </button>
          )}
          <button type="button" className="btn primary" ref={doneBtn} onClick={onClose}>
            Done
          </button>
        </footer>
      </div>
    </div>
  );
}
