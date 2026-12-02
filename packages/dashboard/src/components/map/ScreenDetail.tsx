// The Map's screen detail: the overview (MapPage's ScreenPanel) and, when the engine serves them, the screen's
// Elements and Revisits. The tab, the element and the revisit live in the URL, so a link can open any of them. Without
// an engine that serves elements or revisits, only the overview shows, as before.
import type { Screen } from '@roverqa/shared';
import { type KeyboardEvent, type ReactNode, useCallback } from 'react';
import { useSearchParams } from 'react-router';
import { useQ } from '../../data/hooks.js';
import { DETAIL_TABS, type DetailTab, detailTab } from '../../data/screen-detail-view.js';
import { ScreenElements } from './ScreenElements.js';
import { ScreenRevisits } from './ScreenRevisits.js';
import './screen-detail.css';

export function ScreenDetail({ screen, overview }: { screen: Screen; overview: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const args = { params: { screen_id: screen.id } };
  const elements = useQ('listScreenElements', args);
  const revisits = useQ('listScreenRevisits', args);
  const shown = DETAIL_TABS.filter(
    (t) => t.id === 'overview' || (t.id === 'elements' ? elements.data?.available : revisits.data?.available),
  ).map((t) => t.id);
  const tab = detailTab(params.get('tab'), shown);

  const patch = useCallback(
    (p: Record<string, string | null>) =>
      setParams((cur) => {
        const n = new URLSearchParams(cur);
        for (const [k, v] of Object.entries(p)) v ? n.set(k, v) : n.delete(k);
        return n;
      }),
    [setParams],
  );
  const open = (t: DetailTab) => patch({ tab: t === 'overview' ? null : t });

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = shown.indexOf(tab);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: shown.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = shown[(to + shown.length) % shown.length] ?? 'overview';
    open(next);
    document.getElementById(`detail-tab-${next}`)?.focus();
  };

  if (shown.length === 1) return overview;
  return (
    <div className="detail-panel" data-testid="screen-detail">
      <div className="detail-tabs" role="tablist" aria-label={`${screen.name} details`} style={{ marginBottom: 12 }}>
        {DETAIL_TABS.filter((t) => shown.includes(t.id)).map((t) => (
          <button
            key={t.id}
            id={`detail-tab-${t.id}`}
            type="button"
            role="tab"
            className={`chip ${tab === t.id ? 'active' : ''}`}
            aria-selected={tab === t.id}
            aria-controls="detail-tab-panel"
            tabIndex={tab === t.id ? 0 : -1}
            onKeyDown={onKey}
            onClick={() => open(t.id)}
            data-testid={`detail-tab-${t.id}`}
          >
            {t.label}
            {t.id === 'elements' && elements.data ? ` (${elements.data.items.length})` : ''}
            {t.id === 'revisits' && revisits.data ? ` (${revisits.data.items.length})` : ''}
          </button>
        ))}
      </div>
      <div id="detail-tab-panel" role="tabpanel" aria-labelledby={`detail-tab-${tab}`}>
        {tab === 'overview' && overview}
        {tab === 'elements' && elements.data && (
          <ScreenElements
            screen={screen}
            items={elements.data.items}
            selectedId={params.get('element')}
            onSelect={(id) => patch({ element: id })}
          />
        )}
        {tab === 'revisits' && revisits.data && (
          <ScreenRevisits
            screen={screen}
            items={revisits.data.items}
            selectedId={params.get('revisit')}
            onSelect={(id) => patch({ revisit: id })}
          />
        )}
      </div>
    </div>
  );
}
