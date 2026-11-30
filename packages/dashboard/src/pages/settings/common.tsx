// Shared pieces of the Settings section: the page frame with its sub-nav, section cards, copy buttons and the
// secret reference picker.
import { createContext, type ReactNode, useContext, useEffect, useId, useRef, useState } from 'react';
import { NavLink } from 'react-router';
import { ErrorNote, PageHead } from '../../components/ui.js';
import { ApiRequestError, type FieldError } from '../../data/api.js';
import type { Tone } from '../../data/derive.js';
import { useQ } from '../../data/hooks.js';
import { fieldSummary, plainFieldMessage, secretNameOf } from '../../data/settings-view.js';

const SECTIONS = [
  ['health', 'Health'],
  ['secrets', 'Secrets'],
  ['vision', 'Vision models'],
  ['brain', 'Brain (Claude)'],
  ['hosts', 'Agents & hosts'],
  ['target', 'Target app'],
  ['github', 'GitHub & issues'],
  ['limits', 'Limits & usage caps'],
  ['data', 'Data & retention'],
  ['account', 'Account'],
  ['appearance', 'Appearance'],
] as const;
export type SectionKey = (typeof SECTIONS)[number][0];

/** Page frame: title, sub-nav on the left, the section on the right. */
export function SettingsPage({
  section,
  sub,
  actions,
  children,
}: {
  section: SectionKey;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const label = SECTIONS.find(([k]) => k === section)![1];
  return (
    <>
      <PageHead
        title={section === 'health' ? 'Settings' : `Settings › ${label}`}
        sub={sub ?? 'Connections, secrets and limits for this Rover installation'}
        actions={actions}
      />
      <div className="settings">
        <SubNav />
        <div className="stack settings-body">{children}</div>
      </div>
    </>
  );
}

function SubNav() {
  const summary = useQ('getHealthSummary', {}, { refetchInterval: 60_000 });
  const s = summary.data;
  const problems = (s?.warn ?? 0) + (s?.fail ?? 0);
  return (
    <nav className="subnav" aria-label="Settings" data-testid="settings-nav">
      {SECTIONS.map(([k, label]) => (
        <NavLink key={k} to={`/settings/${k}`} className={({ isActive }) => `subnav-item${isActive ? ' active' : ''}`}>
          {label}
          {k === 'health' && problems > 0 && (
            <span className={`subnav-count ${s?.fail ? 'c-danger' : 'c-warn'}`} title={`${problems} need attention`}>
              <Dot tone={s?.fail ? 'danger' : 'warn'} />
              {problems}
            </span>
          )}
        </NavLink>
      ))}
      <NavLink to="/setup" className="subnav-item subnav-setup">
        Setup wizard
      </NavLink>
    </nav>
  );
}

/** Card with the larger section title of the Settings design. */
export function Section({
  title,
  right,
  children,
  testId,
  className = '',
}: {
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <section className={`card section ${className}`} data-testid={testId}>
      <header className="section-head">
        <h2>{title}</h2>
        {right && <div className="section-right">{right}</div>}
      </header>
      {children}
    </section>
  );
}

export function Dot({ tone }: { tone: Tone }) {
  const cls = tone === 'accent' ? '' : tone === 'neutral' ? 'muted' : tone;
  return <span className={`dot ${cls}`} />;
}

/**
 * Copies `text`; says "Copied" for two seconds. Says "Copy failed" when the clipboard is blocked. A focused button's new
 * name is often not read, so the outcome also goes to a status region.
 */
export function CopyButton({ text, label = 'Copy', className = 'btn sm' }: { text: string; label?: string; className?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const t = setTimeout(() => setState('idle'), 2000);
    return () => clearTimeout(t);
  }, [state]);
  const outcome = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : '';
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() =>
          navigator.clipboard?.writeText(text).then(
            () => setState('copied'),
            () => setState('failed'),
          ) ?? setState('failed')
        }
      >
        {outcome || label}
      </button>
      <span className="sr-only" role="status">
        {outcome}
      </span>
    </>
  );
}

/** Pick a secret for a `*_ref` field. Keeps env: refs (and unknown names) as an extra option. */
export function SecretRefSelect({ value, onChange, label }: { value: string; onChange: (ref: string) => void; label: string }) {
  const secrets = useQ('listSecrets', {});
  const names = (secrets.data ?? []).map((s) => s.name);
  const current = secretNameOf(value);
  const missing = current != null && secrets.data && !names.includes(current);
  return (
    <div className="ref-select">
      <select className="select mono" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {!current && <option value={value}>{value} (environment)</option>}
        {missing && <option value={value}>{current} (missing)</option>}
        {names.map((n) => (
          <option key={n} value={`secret:${n}`}>
            {n}
          </option>
        ))}
      </select>
      <span className={`ref-note ${missing ? 'c-warn' : ''}`}>{missing ? 'not in Secrets' : current ? 'from Secrets' : 'from env'}</span>
    </div>
  );
}

/** One form's rejected fields (from control's 400) and the labels its fields registered under their API paths. */
interface FieldScopeValue {
  fields: readonly FieldError[];
  labels: Map<string, string>;
}
const FieldScopeContext = createContext<FieldScopeValue | null>(null);

/**
 * Wraps one form: a field with a `path` that control rejected in `error` is marked with the reason, and the form's
 * SaveRow names the rejected fields by their labels instead of their API paths.
 */
export function FieldScope({ error, children }: { error: unknown; children: ReactNode }) {
  const labels = useRef(new Map<string, string>()).current;
  const fields = error instanceof ApiRequestError ? error.fields : [];
  return <FieldScopeContext.Provider value={{ fields, labels }}>{children}</FieldScopeContext.Provider>;
}

/** The rejection of the field at `path` in the enclosing FieldScope, registering its label for the summary. */
function useFieldError(path: string | undefined, label: string): string | null {
  const scope = useContext(FieldScopeContext);
  if (!path || !scope) return null;
  scope.labels.set(path, label);
  const f = scope.fields.find((x) => x.path === path);
  return f ? plainFieldMessage(f.message) : null;
}

/**
 * Save button with a short "Saved" confirmation and the mutation error. The confirmation sits in a status region that is
 * always there (a live region added together with its text is often not read) and the error is an alert. With nothing
 * to save the button is aria-disabled, not disabled: a disabled button drops keyboard focus to the page.
 */
export function SaveRow({
  onSave,
  pending,
  saved,
  dirty,
  error,
  children,
}: {
  onSave: () => void;
  pending: boolean;
  saved: boolean;
  dirty: boolean;
  error: unknown;
  children?: ReactNode;
}) {
  const scope = useContext(FieldScopeContext);
  const summary = scope ? fieldSummary(error, scope.labels) : null;
  return (
    <>
      <div className="row section-actions">
        {children}
        <button
          type="button"
          className="btn primary"
          aria-disabled={pending || !dirty}
          onClick={() => {
            if (!pending && dirty) onSave();
          }}
        >
          {pending ? 'Saving…' : 'Save'}
        </button>
        <span className="c-accent meta" role="status">
          {saved && !dirty ? 'Saved' : ''}
        </span>
      </div>
      <ErrorNote error={summary ?? error} />
    </>
  );
}

/** Local draft of a server value: `dirty` until saved, reset when the server value changes. */
export function useDraft<T>(server: T | undefined): [T | undefined, (v: T) => void, boolean, () => void] {
  const [draft, setDraft] = useState<T | undefined>(undefined);
  const key = JSON.stringify(server ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset whenever the server value changes
  useEffect(() => setDraft(undefined), [key]);
  const value = draft ?? server;
  return [value, setDraft, draft !== undefined && JSON.stringify(draft) !== key, () => setDraft(undefined)];
}

/** Number input bound to a nullable number ("off" when empty). */
export function NumField({
  label,
  value,
  onChange,
  min,
  max,
  step,
  placeholder,
  nullable,
  hint,
  path,
  name,
}: {
  label: string;
  value: number | null;
  onChange: (v: number | null) => void;
  min?: number;
  /** Control's upper limit: a larger value is lowered to it while typing. */
  max?: number;
  step?: number;
  placeholder?: string;
  nullable?: boolean;
  hint?: ReactNode;
  /** The value's dotted path in the save request (`usage_caps.run_max_vision_calls`): marks it when control rejects it. */
  path?: string;
  /** The field's name in an error summary when `label` alone is ambiguous on the page ("Vision calls per run"). */
  name?: string;
}) {
  const rejected = useFieldError(path, name ?? label);
  const errorId = useId();
  return (
    <label className="field">
      {label}
      <input
        className="input"
        type="number"
        aria-invalid={rejected ? true : undefined}
        aria-describedby={rejected ? errorId : undefined}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder ?? (nullable ? 'off' : undefined)}
        value={value ?? ''}
        onChange={(e) => {
          if (e.target.value === '') return onChange(nullable ? null : (min ?? 0));
          const n = Number(e.target.value);
          onChange(max !== undefined && n > max ? max : n);
        }}
      />
      {rejected && (
        <span id={errorId} className="field-hint c-danger">
          {rejected}
        </span>
      )}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}
