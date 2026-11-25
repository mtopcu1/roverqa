// One screen as a card: area chip + screen name, visit count, overlay badges. Used by both map views.
import type { Screen } from '@roverqa/shared';
import { overlayLabel, screenLabel } from '../../data/derive.js';

export interface ScreenCardProps {
  screen: Screen;
  overlays?: Screen[];
  size?: 'md' | 'sm';
  review?: boolean;
  unvisited?: boolean;
  selected?: boolean;
  /** Highlighted because the focused screen links to it (Screens view) or a loop returns to it (Flows view). */
  related?: boolean;
  /** Loop badge on a flow step: how many returns land here. */
  loops?: number;
  /** Small text under the name (e.g. "step 3"). */
  note?: string;
  onSelect?: (screenId: string) => void;
  onFocusChange?: (screenId: string | null) => void;
  testId?: string;
}

export function ScreenCard({
  screen,
  overlays = [],
  size = 'md',
  review = false,
  unvisited = false,
  selected = false,
  related = false,
  loops = 0,
  note,
  onSelect,
  onFocusChange,
  testId = 'map-node',
}: ScreenCardProps) {
  const label = screenLabel(screen);
  const cls = ['screen-card', size, review && 'review', unvisited && 'unvisited', selected && 'selected', related && 'related']
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} data-testid={testId} data-screen={screen.id}>
      <button
        type="button"
        className="screen-main nodrag nopan"
        title={screen.name}
        aria-label={`${label.full}, ${screen.visit_count} visit${screen.visit_count === 1 ? '' : 's'}${loops ? `, ${loops} loop${loops === 1 ? '' : 's'} back here` : ''}`}
        aria-pressed={selected}
        onClick={() => onSelect?.(screen.id)}
        onMouseEnter={() => onFocusChange?.(screen.id)}
        onMouseLeave={() => onFocusChange?.(null)}
        onFocus={() => onFocusChange?.(screen.id)}
        onBlur={() => onFocusChange?.(null)}
      >
        <span className={`dot ${review || unvisited ? 'warn' : ''}`} />
        <span className="label">
          {label.chip && <span className="area-chip">{label.chip}</span>}
          <span className="name">{label.main}</span>
          {note && <span className="note">{note}</span>}
        </span>
        {loops > 0 && (
          <span className="loop-badge" title={`${loops} loop${loops === 1 ? '' : 's'} back to this step`}>
            ↺{loops > 1 ? `×${loops}` : ''}
          </span>
        )}
        <span className="count">{screen.visit_count}</span>
      </button>
      {overlays.length > 0 && (
        <div className="overlay-badges">
          {overlays.map((o) => (
            <button
              type="button"
              key={o.id}
              className="overlay-badge nodrag nopan"
              data-testid="overlay-badge"
              aria-label={`${overlayLabel(o).slice(2)} overlay on ${label.full}, ${o.visit_count} visits`}
              aria-pressed={false}
              onClick={(e) => {
                e.stopPropagation();
                onSelect?.(o.id);
              }}
            >
              <span>{overlayLabel(o)}</span>
              <span className="count">{o.visit_count}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Rendered height of a md card, for the layout. */
export const cardHeight = (overlays: number) => 46 + (overlays > 0 ? 8 + overlays * 24 : 0);
