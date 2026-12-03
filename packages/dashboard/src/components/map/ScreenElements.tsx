// A screen's Elements tab: the elements the engine knows on it and, for the one picked, its identity with where each
// part comes from, every use with what it did, similar elements, the learned pattern and the deviations (each a lead).
import type { ElementDetail, ElementSummary, Screen } from '@roverqa/shared';
import { Link } from 'react-router';
import { leadHref, outcomeText } from '../../data/effects-view.js';
import { relTime } from '../../data/format.js';
import { useNow, useProjectId, useQ } from '../../data/hooks.js';
import { elementHref, patternText, sourceLabel, stepHref } from '../../data/screen-detail-view.js';
import { OutlinedFrame } from '../effects/OutlinedFrame.js';
import { Confidence } from '../leads/Confidence.js';
import { Card, Empty, QueryState } from '../ui.js';

export function ScreenElements({
  screen,
  items,
  selectedId,
  onSelect,
}: {
  screen: Screen;
  items: ElementSummary[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const selected = items.find((e) => e.element_id === selectedId) ?? null;
  return (
    <Card title="Elements" testId="screen-elements">
      {screen.thumbnail && selected?.rect && (
        <OutlinedFrame
          image={screen.thumbnail}
          alt={`${screen.name} with ${selected.label} outlined`}
          caption="Where it is"
          boxes={[{ key: selected.element_id, kind: 'other', rect: selected.rect, label: selected.label, active: true }]}
          testId="element-frame"
        />
      )}
      <div className="element-list" role="listbox" aria-label={`Elements on ${screen.name}`} style={{ marginTop: 12 }}>
        {items.map((e) => (
          <button
            key={e.element_id}
            type="button"
            role="option"
            aria-selected={e.element_id === selectedId}
            className={`element-row${e.element_id === selectedId ? ' selected' : ''}`}
            onClick={() => onSelect(e.element_id === selectedId ? null : e.element_id)}
            data-testid="element-row"
          >
            <span className="name">{e.label}</span>
            {e.kind && <span className="badge neutral">{e.kind}</span>}
            {e.deviations > 0 && <span className="badge warn">{e.deviations === 1 ? '1 lead' : `${e.deviations} leads`}</span>}
            <span className="meta">{e.uses === 1 ? '1 use' : `${e.uses} uses`}</span>
          </button>
        ))}
        {!items.length && <Empty>The engine knows no elements on this screen yet.</Empty>}
      </div>
      {selected ? (
        <ElementInfo elementId={selected.element_id} />
      ) : (
        items.length > 0 && (
          <p className="meta" style={{ marginTop: 12 }}>
            Pick an element to see where its identity comes from, its uses and what using it usually does.
          </p>
        )
      )}
    </Card>
  );
}

function ElementInfo({ elementId }: { elementId: string }) {
  const projectId = useProjectId();
  const q = useQ('getElement', projectId ? { params: { project_id: projectId, element_id: elementId } } : null);
  return (
    <QueryState q={q} what="the element">
      {q.data && <ElementSections el={q.data} />}
    </QueryState>
  );
}

function ElementSections({ el }: { el: ElementDetail }) {
  const now = useNow(10_000);
  return (
    <div data-testid="element-detail">
      <section className="detail-section">
        <h3>Identity</h3>
        <ul className="detail-list" data-testid="element-identity">
          {el.identity.map((p) => (
            <li key={`${p.source}:${p.value}`} className="identity-part">
              <span className="src">{sourceLabel(p.source)}</span>
              <span>
                {p.value}
                {p.score !== null && <span className="meta"> · {Math.round(p.score * 100)}%</span>}
              </span>
            </li>
          ))}
          {!el.identity.length && <li className="muted">Not described yet.</li>}
        </ul>
      </section>

      {el.patterns.length > 0 && (
        <section className="detail-section">
          <h3>What using it usually does</h3>
          <ul className="detail-list" data-testid="element-patterns">
            {el.patterns.map((p) => (
              <li key={p.id}>
                <span>{patternText(p)}</span>
                <span className="pattern-bar" aria-hidden="true">
                  <span className="pattern-fill" style={{ width: `${(p.agreeing / p.seen) * 100}%` }} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {el.deviations.length > 0 && (
        <section className="detail-section">
          <h3>Deviations</h3>
          <ul className="detail-list" data-testid="element-deviations">
            {el.deviations.map((d) => (
              <li key={d.lead_id}>
                <span>{d.summary}</span>
                <span className="meta">{relTime(d.raised_at, now)}</span>
                <Link className="badge warn" to={leadHref(d.lead_id)} data-testid="element-lead">
                  Open lead
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="detail-section">
        <h3>Uses</h3>
        <ul className="detail-list" data-testid="element-uses">
          {el.uses.map((u) => {
            const href = stepHref(u.session_id, u.step_id);
            const outcome = outcomeText(u.outcome);
            return (
              <li key={u.input_id}>
                {href ? <Link to={href}>{u.effect}</Link> : <span>{u.effect}</span>}
                {outcome && <span className="badge neutral">{outcome}</span>}
                <Confidence score={u.confidence.score} reason={u.confidence.reason_code} compact />
                <span className="meta">{relTime(u.acted_at, now)}</span>
              </li>
            );
          })}
          {!el.uses.length && <li className="muted">Not used yet.</li>}
        </ul>
      </section>

      {el.similar.length > 0 && (
        <section className="detail-section">
          <h3>Similar elements</h3>
          <ul className="detail-list" data-testid="element-similar">
            {el.similar.map((s) => (
              <li key={s.element_id}>
                {s.screen_id ? <Link to={elementHref(s.screen_id, s.element_id)}>{s.label}</Link> : <span>{s.label}</span>}
                {s.screen_name && <span className="meta">on {s.screen_name}</span>}
                <span className="meta">· {Math.round(s.score * 100)}% alike</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
