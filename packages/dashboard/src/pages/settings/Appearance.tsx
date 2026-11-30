// Settings › Appearance: the colour theme (one card per theme, a mini dashboard drawn in its tokens) and the L shortcut.
// The choice is stored in this browser only (localStorage), not in control.
import { RoverMark } from '../../components/Brand.js';
import { useShortcuts } from '../../data/shortcuts.js';
import { THEMES, type ThemeId, useTheme } from '../../theme/theme.js';
import { Section, SettingsPage } from './common.js';

export function AppearanceSection() {
  const [theme, setTheme] = useTheme();
  const [shortcuts, setShortcuts] = useShortcuts();
  return (
    <SettingsPage section="appearance" sub="How the dashboard looks in this browser.">
      <Section title="Theme" testId="theme-picker">
        <p className="secondary theme-note">Stored in this browser only. The favicon and app icon stay mint.</p>
        <div className="theme-grid" role="radiogroup" aria-label="Theme">
          {THEMES.map((t) => (
            <label key={t.id} className={`theme-card${theme === t.id ? ' selected' : ''}`} data-testid="theme-card">
              <input
                type="radio"
                name="theme"
                className="visually-hidden"
                value={t.id}
                checked={theme === t.id}
                onChange={() => setTheme(t.id)}
                aria-label={t.name}
              />
              <ThemePreview id={t.id} />
              <span className="theme-meta">
                <span className="theme-name">
                  {t.name}
                  {theme === t.id && <span className="badge accent">Active</span>}
                </span>
                <span className="meta">{t.blurb}</span>
              </span>
            </label>
          ))}
        </div>
      </Section>
      <Section title="Keyboard shortcuts" testId="shortcuts">
        <label className="row">
          <input type="checkbox" checked={shortcuts} onChange={(e) => setShortcuts(e.target.checked)} />
          Keyboard shortcut L opens Launch
        </label>
        <p className="secondary">A single key, so speech input or a stray key press can trigger it. Stored in this browser only.</p>
      </Section>
    </SettingsPage>
  );
}

/** A mini dashboard (sidebar, a KPI, a bar chart, a status row) scoped to one theme via data-theme. */
function ThemePreview({ id }: { id: ThemeId }) {
  return (
    <span className="theme-preview" data-theme={id} aria-hidden="true">
      <span className="tp-side">
        <span className="tp-brand">
          <RoverMark size={12} />
          <span className="tp-line strong" />
        </span>
        <span className="tp-nav active" />
        <span className="tp-nav" />
        <span className="tp-nav" />
        <span className="tp-nav" />
      </span>
      <span className="tp-main">
        <span className="tp-line title" />
        <span className="tp-row">
          <span className="tp-card">
            <span className="tp-line" />
            <span className="tp-kpi">2 / 2</span>
          </span>
          <span className="tp-card">
            <span className="tp-line" />
            <span className="tp-bars">
              <span style={{ height: '55%' }} className="tp-bar b-accent" />
              <span style={{ height: '80%' }} className="tp-bar b-accent" />
              <span style={{ height: '40%' }} className="tp-bar b-info" />
              <span style={{ height: '65%' }} className="tp-bar b-info" />
              <span style={{ height: '30%' }} className="tp-bar b-warn" />
              <span style={{ height: '45%' }} className="tp-bar b-danger" />
            </span>
          </span>
        </span>
        <span className="tp-card tp-status">
          <span className="tp-dot b-accent" />
          <span className="tp-line strong" />
          <span className="tp-pill">ok</span>
          <span className="tp-pill danger">bug</span>
        </span>
      </span>
    </span>
  );
}
