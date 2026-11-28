// Personas: the people Rover plays. A stats strip, one card per persona (picture, style, tagline, status, Edit and
// Launch), a dashed "New persona" card, and a 600px side sheet to edit one or add a new one (blank or a preset).
import { PERSONA_AVATARS, Persona, type PersonaAvatar, type PersonaStats, presetPersonas } from '@roverqa/shared';
import { type ReactNode, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useOpenLaunch } from '../components/launch/open.js';
import { ErrorNote, PageHead, QueryState } from '../components/ui.js';
import { useM, useNow, useProjectId, useQ } from '../data/hooks.js';
import {
  AVATARS,
  countsLine,
  initials,
  missingPresets,
  personaIdFor,
  SCREENS,
  type ScreenKey,
  screenOf,
  statusLine,
  styleOf,
  topFinder,
} from '../data/personas.js';

const blankPersona = (): Persona =>
  Persona.parse({
    id: 'per_newpersona',
    name: 'New persona',
    system_prompt: 'You are a first-time user of this app. Explore and report anything that looks broken.',
  });

type Editing = { persona: Persona; isNew: boolean } | null;

/** The size of the preset cast, for the "New persona" copy. */
const PRESET_COUNT = presetPersonas().length;

export function Personas() {
  const projectId = useProjectId();
  const now = useNow(30_000);
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const statsQ = useQ('listPersonaStats', projectId ? { params: { project_id: projectId } } : null, { refetchInterval: 15_000 });
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 1 } } : null);
  const personas = project.data?.personas ?? [];
  const stats = statsQ.data ?? [];
  const statOf = (id: string) => stats.find((s) => s.persona_id === id);
  const [editing, setEditing] = useState<Editing>(null);
  const openLaunch = useOpenLaunch();

  const startNew = () => setEditing({ persona: blankPersona(), isNew: true });

  // `?new=1` (the Launch sheet's "+ New persona") opens the sheet for a new persona.
  const [params, setParams] = useSearchParams();
  const wantsNew = params.get('new') === '1';
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per `?new=1`, when the personas are loaded
  useEffect(() => {
    if (!wantsNew || !project.data) return;
    startNew();
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        next.delete('new');
        return next;
      },
      { replace: true },
    );
  }, [wantsNew, project.data]);

  const top = topFinder(personas, stats);
  const bugs = stats.reduce((n, s) => n + s.bugs_found, 0);

  return (
    <>
      <PageHead
        title="Personas"
        sub="The people Rover plays. Each one uses the app differently; their habits steer how the agent explores."
        actions={
          <button type="button" className="btn" onClick={startNew}>
            New persona
          </button>
        }
      />
      <QueryState q={project} what="personas">
        <ErrorNote error={statsQ.error} />
        <div className="persona-strip" data-testid="persona-strip">
          <Stat label="personas" value={personas.length} />
          <Stat label="runs" value={runs.data?.page.total ?? '—'} />
          <Stat label="bugs found" value={bugs} />
          <Stat label="top finder" value={top ? `${top.name} · ${top.bugs} ${top.bugs === 1 ? 'bug' : 'bugs'}` : '—'} />
          <span className="meta persona-strip-hint">Habits are passed to the agent as exploration hints.</span>
        </div>
        {project.data && personas.length === 0 && (
          <div className="notice persona-empty" data-testid="persona-empty">
            <span>No personas yet. Add people from the preset cast of {PRESET_COUNT}, or start a blank one.</span>
            <button type="button" className="btn primary" onClick={startNew}>
              Choose from the preset cast
            </button>
          </div>
        )}
        <div className="persona-grid" data-testid="persona-list">
          {personas.map((p) => {
            const s = statOf(p.id);
            const st = statusLine(s, now);
            const adv = styleOf(p) === 'adversarial';
            return (
              <article key={p.id} className={`persona-card ${adv ? 'adversarial' : ''}`} data-testid={`persona-card-${p.id}`}>
                <div className="persona-card-top">
                  <Avatar persona={p} size={56} />
                  <div className="persona-card-id">
                    <div className="row persona-card-name">
                      <span className="persona-name">{p.name}</span>
                      <StyleBadge persona={p} />
                    </div>
                    {p.tagline && <div className="persona-tagline">{p.tagline}</div>}
                    <div className={`meta ${st.running ? 'c-accent' : ''}`}>{st.running ? `● ${st.text}` : st.text}</div>
                  </div>
                </div>
                {p.hints.length > 0 && (
                  <ul className="persona-habits">
                    {p.hints.slice(0, 4).map((h) => (
                      <li key={h} className="chip static persona-habit" title={h}>
                        <span className="persona-habit-text">{h}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <footer className="persona-card-foot">
                  <span className="meta">{countsLine(s)}</span>
                  <span className="persona-gap" />
                  <button type="button" className="btn xs" onClick={() => setEditing({ persona: p, isNew: false })}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() => openLaunch({ kind: 'persona', personaId: p.id })}
                    aria-label={`Launch ${p.name}`}
                  >
                    ▶ Launch
                  </button>
                </footer>
              </article>
            );
          })}
          <button type="button" className="persona-card persona-new" onClick={startNew} data-testid="persona-new">
            <span className="persona-new-plus" aria-hidden>
              +
            </span>
            <span>New persona</span>
            <span className="meta">Pick from the preset cast of {PRESET_COUNT} or start blank</span>
          </button>
        </div>
      </QueryState>
      {editing && projectId && (
        <PersonaSheet
          key={`${editing.persona.id}:${editing.isNew}`}
          projectId={projectId}
          persona={editing.persona}
          isNew={editing.isNew}
          personas={personas}
          stats={statOf(editing.persona.id)}
          now={now}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <span className="persona-stat">
      <strong>{value}</strong> <span className="meta">{label}</span>
    </span>
  );
}

export function Avatar({ persona, size }: { persona: Pick<Persona, 'avatar' | 'name'>; size: number }) {
  const style = { width: size, height: size };
  if (persona.avatar) return <img className="avatar" src={AVATARS[persona.avatar].src} alt={AVATARS[persona.avatar].alt} style={style} />;
  return (
    <span className="avatar avatar-initials" style={{ ...style, fontSize: Math.round(size * 0.36) }} role="img" aria-label={persona.name}>
      {initials(persona.name)}
    </span>
  );
}

function StyleBadge({ persona }: { persona: Pick<Persona, 'act_granularity'> }) {
  return styleOf(persona) === 'adversarial' ? (
    <span className="badge danger">Adversarial</span>
  ) : (
    <span className="badge neutral">Explorer</span>
  );
}

// ------------------------------------------------------------------------------------------------ edit sheet

function PersonaSheet({
  projectId,
  persona,
  isNew,
  personas,
  stats,
  now,
  onClose,
}: {
  projectId: string;
  persona: Persona;
  isNew: boolean;
  personas: readonly Persona[];
  stats: PersonaStats | undefined;
  now: number;
  onClose: () => void;
}) {
  const [p, setP] = useState(persona);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [screen, setScreen] = useState<ScreenKey>(screenOf(persona.viewport));
  const [habit, setHabit] = useState('');
  const save = useM('putPersona', ['getProject', 'listProjects', 'listPersonaStats']);
  const del = useM('deletePersona', ['getProject', 'listProjects', 'listPersonaStats']);
  const set = <K extends keyof Persona>(k: K, v: Persona[K]) => setP((cur) => ({ ...cur, [k]: v }));
  const presets = isNew ? missingPresets(personas) : [];
  const st = statusLine(stats, now);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const addHabit = () => {
    const h = habit.trim();
    if (h && !p.hints.includes(h)) set('hints', [...p.hints, h]);
    setHabit('');
  };

  const submit = () => {
    const taken = personas.map((x) => x.id);
    const body = { ...p, id: isNew && !presets.some((x) => x.id === p.id) ? personaIdFor(p.name, taken) : p.id };
    const parsed = Persona.safeParse(body);
    if (!parsed.success) {
      setError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
      return;
    }
    setError(null);
    save.mutate({ params: { project_id: projectId, persona_id: body.id }, body: parsed.data }, { onSuccess: onClose });
  };

  return (
    <>
      <div className="sheet-scrim" onClick={onClose} aria-hidden data-testid="persona-scrim" />
      <aside className="sheet" role="dialog" aria-modal="true" aria-labelledby="persona-sheet-title" data-testid="persona-sheet">
        <header className="sheet-head">
          <h2 id="persona-sheet-title">{isNew ? 'New persona' : 'Edit persona'}</h2>
          <span className="spacer" />
          <button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="sheet-body">
          {isNew && (
            <Section
              title={`Preset cast of ${PRESET_COUNT}`}
              hint={presets.length === PRESET_COUNT ? 'pick one, or start blank below' : `${presets.length} not in this project yet`}
            >
              {presets.length === 0 && <p className="meta">All {PRESET_COUNT} presets are already in this project. Start blank below.</p>}
              <div className="persona-presets" data-testid="persona-presets">
                {presets.map((x) => (
                  <button
                    key={x.id}
                    type="button"
                    className={`chip persona-preset ${p.id === x.id ? 'active' : ''}`}
                    aria-pressed={p.id === x.id}
                    title={x.tagline}
                    onClick={() => {
                      setP(x);
                      setScreen(screenOf(x.viewport));
                    }}
                  >
                    <Avatar persona={x} size={22} />
                    {x.name}
                  </button>
                ))}
              </div>
            </Section>
          )}

          <div className="persona-hero">
            <Avatar persona={p} size={88} />
            <div className="persona-hero-fields">
              <input className="input persona-hero-name" aria-label="Name" value={p.name} onChange={(e) => set('name', e.target.value)} />
              <input
                className="input"
                aria-label="Tagline"
                placeholder="e.g. 78 · Tech novice"
                maxLength={80}
                value={p.tagline}
                onChange={(e) => set('tagline', e.target.value)}
              />
              {!isNew && (
                <span className="meta" data-testid="persona-record">
                  {countsLine(stats)} · {st.text}
                </span>
              )}
            </div>
          </div>

          <Section title="Picture">
            <div className="persona-pictures">
              <button
                type="button"
                className={`persona-pic ${p.avatar === null ? 'on' : ''}`}
                aria-pressed={p.avatar === null}
                aria-label="Initials"
                onClick={() => set('avatar', null)}
              >
                <Avatar persona={{ ...p, avatar: null }} size={38} />
              </button>
              {PERSONA_AVATARS.map((k: PersonaAvatar) => (
                <button
                  key={k}
                  type="button"
                  className={`persona-pic ${p.avatar === k ? 'on' : ''}`}
                  aria-pressed={p.avatar === k}
                  aria-label={AVATARS[k].alt}
                  onClick={() => set('avatar', k)}
                >
                  <img src={AVATARS[k].src} alt="" className="avatar" width={38} height={38} />
                </button>
              ))}
            </div>
          </Section>

          <Section title="Style">
            <div className="persona-styles">
              {(
                [
                  ['coarse', 'Explorer', 'careful, coarse steps'],
                  ['fine', 'Adversarial', 'fine-grained, tries to break things'],
                ] as const
              ).map(([g, label, hint]) => (
                <button
                  key={g}
                  type="button"
                  className={`persona-style ${p.act_granularity === g ? 'on' : ''} ${g === 'fine' ? 'adversarial' : ''}`}
                  aria-pressed={p.act_granularity === g}
                  onClick={() => set('act_granularity', g)}
                >
                  <strong>{label}</strong>
                  <span className="meta">{hint}</span>
                </button>
              ))}
            </div>
          </Section>

          <Section title="Who they are" hint="the agent reads this">
            <textarea
              className="textarea"
              rows={4}
              aria-label="Who they are"
              value={p.system_prompt}
              onChange={(e) => set('system_prompt', e.target.value)}
            />
          </Section>

          <Section title="Habits" hint="steer the exploration">
            <div className="persona-habits edit">
              {p.hints.map((h) => (
                <span key={h} className="chip static persona-habit" title={h}>
                  <span className="persona-habit-text">{h}</span>
                  <button
                    type="button"
                    className="persona-habit-x"
                    aria-label={`Remove habit ${h}`}
                    onClick={() =>
                      set(
                        'hints',
                        p.hints.filter((x) => x !== h),
                      )
                    }
                  >
                    ✕
                  </button>
                </span>
              ))}
              <span className="row persona-habit-add">
                <input
                  className="input"
                  placeholder="+ add habit"
                  aria-label="Add habit"
                  value={habit}
                  onChange={(e) => setHabit(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addHabit();
                    }
                  }}
                />
                {habit.trim() && (
                  <button type="button" className="btn xs" onClick={addHabit}>
                    Add
                  </button>
                )}
              </span>
            </div>
          </Section>

          <Section title="Screen">
            <div className="row persona-screens">
              {SCREENS.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`chip ${screen === s.key ? 'active' : ''}`}
                  aria-pressed={screen === s.key}
                  onClick={() => {
                    setScreen(s.key);
                    set('viewport', { ...p.viewport, width: s.width, height: s.height });
                  }}
                >
                  {s.label} <span className="meta">{`${s.width}×${s.height}`}</span>
                </button>
              ))}
              <button
                type="button"
                className={`chip ${screen === 'custom' ? 'active' : ''}`}
                aria-pressed={screen === 'custom'}
                onClick={() => setScreen('custom')}
              >
                Custom
              </button>
            </div>
            {screen === 'custom' && (
              <div className="row">
                <input
                  className="input persona-size"
                  type="number"
                  aria-label="Width"
                  min={320}
                  max={3840}
                  value={p.viewport.width}
                  onChange={(e) => set('viewport', { ...p.viewport, width: Number(e.target.value) })}
                />
                <span className="meta">×</span>
                <input
                  className="input persona-size"
                  type="number"
                  aria-label="Height"
                  min={240}
                  max={2160}
                  value={p.viewport.height}
                  onChange={(e) => set('viewport', { ...p.viewport, height: Number(e.target.value) })}
                />
              </div>
            )}
            <p className="meta">Window size only: the agent's browser stays a desktop browser (mouse, no touch, desktop user agent).</p>
          </Section>

          <Section title="Language, time zone, brain">
            <div className="form-grid persona-env">
              <label className="field">
                Language
                <input className="input" value={p.locale} onChange={(e) => set('locale', e.target.value)} />
              </label>
              <label className="field">
                Time zone
                <input className="input" value={p.timezone} onChange={(e) => set('timezone', e.target.value)} />
              </label>
              <label className="field">
                Brain
                <input
                  className="input"
                  placeholder="project default"
                  value={p.brain_model ?? ''}
                  onChange={(e) => set('brain_model', e.target.value.trim() ? e.target.value : null)}
                />
              </label>
            </div>
          </Section>

          {!isNew && (
            <Section title="Track record">
              {stats?.recent_findings.length ? (
                <ul className="persona-record">
                  {stats.recent_findings.map((f) => (
                    <li key={f.id}>
                      <span className="badge neutral">{f.severity}</span>
                      <Link to={`/findings/${f.id}`} onClick={onClose}>
                        {f.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">No confirmed bugs yet.</p>
              )}
            </Section>
          )}
          {(error || save.error || del.error) && (
            <div style={{ marginTop: 12 }}>
              {error ? <div className="notice danger">{error}</div> : <ErrorNote error={save.error ?? del.error} />}
            </div>
          )}
        </div>
        <footer className="sheet-foot">
          {!isNew &&
            (confirmDelete ? (
              <span className="row">
                <span className="meta">Delete {persona.name}?</span>
                <button
                  type="button"
                  className="btn danger"
                  disabled={del.isPending}
                  data-testid="persona-delete-confirm"
                  onClick={() => del.mutate({ params: { project_id: projectId, persona_id: persona.id } }, { onSuccess: onClose })}
                >
                  Delete
                </button>
                <button type="button" className="btn ghost" onClick={() => setConfirmDelete(false)}>
                  Keep
                </button>
              </span>
            ) : (
              <button type="button" className="btn ghost" onClick={() => setConfirmDelete(true)}>
                Delete
              </button>
            ))}
          <span className="persona-gap" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={save.isPending} onClick={submit} data-testid="persona-save">
            {isNew ? 'Add persona' : 'Save'}
          </button>
        </footer>
      </aside>
    </>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="sheet-section">
      <h3>
        <span className="sheet-section-title">{title}</span>
        {hint && <span className="meta">{hint}</span>}
      </h3>
      {children}
    </section>
  );
}
