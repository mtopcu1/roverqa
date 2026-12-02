// A screen's Revisits tab: pick a later visit and see it beside the visit before it, with what is new, vanished or
// changed outlined, and each change next to the earlier act that explains it. A change nothing explains gets a low
// confidence chip and is listed for review only: it never becomes a lead or a finding.
import type { Revisit, RevisitChange, RevisitSummary, Screen } from '@roverqa/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { fmtDateTime, relTime } from '../../data/format.js';
import { useNow, useQ } from '../../data/hooks.js';
import { changeGroups, REVISIT_LABEL, revisitBoxes, revisitChangeText, revisitKinds, stepHref } from '../../data/screen-detail-view.js';
import { OutlinedFrame, RegionLegend } from '../effects/OutlinedFrame.js';
import { Confidence } from '../leads/Confidence.js';
import { Card, Empty, QueryState } from '../ui.js';

export function ScreenRevisits({
  screen,
  items,
  selectedId,
  onSelect,
}: {
  screen: Screen;
  items: RevisitSummary[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const now = useNow(10_000);
  // Newest first; the newest is shown until another is picked.
  const current = items.find((r) => r.id === selectedId) ?? items[0] ?? null;
  return (
    <Card title="Revisits" testId="screen-revisits">
      {current ? (
        <>
          <div className="revisit-pick">
            <label className="meta" htmlFor="revisit-pick">
              Revisit
            </label>
            <select
              id="revisit-pick"
              className="input sm"
              value={current.id}
              onChange={(e) => onSelect(e.target.value)}
              data-testid="revisit-pick"
            >
              {items.map((r) => (
                <option key={r.id} value={r.id}>
                  {fmtDateTime(r.at)} · {revisitChangeText(r)}
                </option>
              ))}
            </select>
          </div>
          <RevisitView key={current.id} screen={screen} summary={current} now={now} />
        </>
      ) : (
        <Empty>No revisits yet: this screen was seen on one visit only.</Empty>
      )}
    </Card>
  );
}

function RevisitView({ screen, summary, now }: { screen: Screen; summary: RevisitSummary; now: number }) {
  const q = useQ('getScreenRevisit', { params: { screen_id: screen.id, revisit_id: summary.id } });
  return (
    <QueryState q={q} what="the revisit">
      {q.data && <RevisitBody revisit={q.data} screen={screen} now={now} />}
    </QueryState>
  );
}

function RevisitBody({ revisit, screen, now }: { revisit: Revisit; screen: Screen; now: number }) {
  // The change picked in the list: its outline is highlighted on the frames.
  const [active, setActive] = useState<number | null>(null);
  return (
    <>
      <div className="frame-pair" data-testid="revisit-frames">
        <OutlinedFrame
          image={revisit.last.image}
          alt={`${screen.name} on the last visit`}
          caption={`Last visit · ${relTime(revisit.last.at, now)}`}
          boxes={revisitBoxes(revisit, 'last', active)}
          testId="revisit-last"
        />
        <OutlinedFrame
          image={revisit.this.image}
          alt={`${screen.name} on this visit`}
          caption={`This visit · ${relTime(revisit.this.at, now)}`}
          boxes={revisitBoxes(revisit, 'this', active)}
          testId="revisit-this"
        />
      </div>
      <RegionLegend kinds={revisitKinds(revisit)} labels={REVISIT_LABEL} />
      {changeGroups(revisit.changes).map((g) => (
        <section key={g.kind} className="detail-section" data-testid={`changes-${g.kind}`}>
          <h3>
            {g.title} ({g.items.length})
          </h3>
          <ul className="detail-list">
            {g.items.map((c) => {
              const i = revisit.changes.indexOf(c);
              return (
                <li key={`${c.kind}:${c.element_id ?? c.label}:${i}`}>
                  <ChangeItem change={c} active={active === i} onPick={() => setActive(active === i ? null : i)} now={now} />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {!revisit.changes.length && <p className="meta">Nothing changed since the last visit.</p>}
    </>
  );
}

function ChangeItem({ change, active, onPick, now }: { change: RevisitChange; active: boolean; onPick: () => void; now: number }) {
  const cause = change.explained_by;
  const href = cause ? stepHref(cause.session_id, cause.step_id) : null;
  return (
    <div className={`change-item${active ? ' active' : ''}`} data-testid="revisit-change">
      <span className="change-head">
        <button type="button" className="change-label" aria-pressed={active} onClick={onPick} title="Highlight on the frames">
          {change.label}
        </button>
        {change.detail && <span className="meta">{change.detail}</span>}
        {!cause && <Confidence score={change.confidence.score} reason={change.confidence.reason_code} compact />}
      </span>
      {cause ? (
        <span className="meta" data-testid="change-cause">
          Explained by {href ? <Link to={href}>{cause.summary}</Link> : cause.summary} · {relTime(cause.acted_at, now)}
        </span>
      ) : (
        <span className="meta review-only" data-testid="change-unexplained">
          No earlier action explains it · listed for review only
        </span>
      )}
    </div>
  );
}
