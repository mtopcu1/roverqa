import { Persona } from '@roverqa/shared';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { Card, Empty, ErrorNote, PageHead } from '../components/ui.js';
import { useM, useProjectId, useQ } from '../data/hooks.js';

const VIEWPORTS = [
  [1280, 720],
  [1536, 864],
  [1920, 1080],
] as const;

/** Persona id from a name: `per_` + lowercase alphanumerics (the contract allows 4-40 chars after the prefix). */
export function personaIdFor(name: string, taken: readonly string[]): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 32)
    .padEnd(4, 'x');
  let idv = `per_${base}`;
  for (let i = 2; taken.includes(idv); i++) idv = `per_${base}${i}`;
  return idv;
}

const blankPersona = (): Persona =>
  Persona.parse({
    id: 'per_newpersona',
    name: 'New persona',
    system_prompt: 'You are a first-time user of this app. Explore and report anything that looks broken.',
  });

export function Personas() {
  const projectId = useProjectId();
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const personas = project.data?.personas ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<Persona | null>(null);
  const [isNew, setIsNew] = useState(false);

  useEffect(() => {
    if (!draft && personas[0]) {
      setSelected(personas[0].id);
      setDraft(personas[0]);
    }
  }, [draft, personas]);

  // `?new=1` (the Launch sheet's "+ New persona") starts a blank persona.
  const [params, setParams] = useSearchParams();
  const wantsNew = params.get('new') === '1';
  const startNew = () => {
    const p = blankPersona();
    p.id = personaIdFor(
      p.name,
      personas.map((x) => x.id),
    );
    setSelected(p.id);
    setDraft(p);
    setIsNew(true);
  };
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

  return (
    <>
      <PageHead
        title="Personas"
        sub="Who the agents pretend to be. Start agents with Launch."
        actions={
          <button type="button" className="btn" onClick={startNew}>
            New persona
          </button>
        }
      />
      <div className="two-col" style={{ gridTemplateColumns: '340px minmax(0, 1fr)', marginBottom: 16 }}>
        <Card title="Personas" testId="persona-list">
          <div className="sep-list">
            {personas.map((p) => (
              <button
                type="button"
                key={p.id}
                className={`finding-row ${selected === p.id ? 'selected' : ''}`}
                style={{ margin: 0, width: '100%', border: 'none', textAlign: 'left' }}
                onClick={() => {
                  setSelected(p.id);
                  setDraft(p);
                  setIsNew(false);
                }}
              >
                <span>{p.name}</span>
                <span className="meta">
                  {p.viewport.width}×{p.viewport.height} · {p.act_granularity} steps · {p.locale}
                  {p.brain_model ? ` · ${p.brain_model}` : ''}
                </span>
              </button>
            ))}
            {!personas.length && <Empty>No personas yet.</Empty>}
          </div>
        </Card>
        {draft && projectId ? (
          <PersonaForm
            key={draft.id}
            projectId={projectId}
            persona={draft}
            isNew={isNew}
            onSaved={(p) => {
              setDraft(p);
              setSelected(p.id);
              setIsNew(false);
            }}
            onDeleted={() => {
              setDraft(null);
              setSelected(null);
            }}
          />
        ) : (
          <Card>
            <Empty>Select a persona.</Empty>
          </Card>
        )}
      </div>
    </>
  );
}

function PersonaForm({
  projectId,
  persona,
  isNew,
  onSaved,
  onDeleted,
}: {
  projectId: string;
  persona: Persona;
  isNew: boolean;
  onSaved: (p: Persona) => void;
  onDeleted: () => void;
}) {
  const [p, setP] = useState(persona);
  const [error, setError] = useState<string | null>(null);
  const save = useM('putPersona', ['getProject', 'listProjects']);
  const del = useM('deletePersona', ['getProject', 'listProjects']);
  const set = <K extends keyof Persona>(k: K, v: Persona[K]) => setP((cur) => ({ ...cur, [k]: v }));
  const vpKey = `${p.viewport.width}x${p.viewport.height}`;

  const submit = () => {
    const parsed = Persona.safeParse(p);
    if (!parsed.success) {
      setError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
      return;
    }
    setError(null);
    save.mutate({ params: { project_id: projectId, persona_id: p.id }, body: parsed.data }, { onSuccess: (r) => onSaved(r) });
  };

  return (
    <Card title={isNew ? 'New persona' : 'Edit persona'} testId="persona-form">
      <div className="form-grid">
        <label className="field">
          Name
          <input className="input" value={p.name} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          Brain model override
          <input
            className="input"
            placeholder="project default"
            value={p.brain_model ?? ''}
            onChange={(e) => set('brain_model', e.target.value.trim() ? e.target.value : null)}
          />
        </label>
        <label className="field full">
          System prompt
          <textarea className="textarea" rows={4} value={p.system_prompt} onChange={(e) => set('system_prompt', e.target.value)} />
        </label>
        <label className="field">
          Viewport
          <select
            className="select"
            value={vpKey}
            onChange={(e) => {
              const [w, h] = e.target.value.split('x').map(Number);
              set('viewport', { ...p.viewport, width: w!, height: h! });
            }}
          >
            {VIEWPORTS.map(([w, h]) => (
              <option key={`${w}x${h}`} value={`${w}x${h}`}>
                {w}×{h}
              </option>
            ))}
            {!VIEWPORTS.some(([w, h]) => `${w}x${h}` === vpKey) && <option value={vpKey}>{vpKey.replace('x', '×')}</option>}
          </select>
        </label>
        <label className="field">
          Action size
          <select
            className="select"
            value={p.act_granularity}
            onChange={(e) => set('act_granularity', e.target.value as Persona['act_granularity'])}
          >
            <option value="coarse">Coarse (short goals per act)</option>
            <option value="fine">Fine (one action per act)</option>
          </select>
        </label>
        <label className="field">
          Locale
          <input className="input" value={p.locale} onChange={(e) => set('locale', e.target.value)} />
        </label>
        <label className="field">
          Time zone
          <input className="input" value={p.timezone} onChange={(e) => set('timezone', e.target.value)} />
        </label>
      </div>
      {(error || save.error) && (
        <div style={{ marginTop: 12 }}>{error ? <div className="notice danger">{error}</div> : <ErrorNote error={save.error} />}</div>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        <button type="button" className="btn primary" disabled={save.isPending} onClick={submit}>
          {save.isSuccess && !save.isPending ? 'Saved' : 'Save persona'}
        </button>
        {!isNew && (
          <button
            type="button"
            className="btn"
            disabled={del.isPending}
            onClick={() => del.mutate({ params: { project_id: projectId, persona_id: persona.id } }, { onSuccess: onDeleted })}
          >
            Delete
          </button>
        )}
        <span className="meta mono" style={{ marginLeft: 'auto' }}>
          {p.id}
        </span>
      </div>
    </Card>
  );
}
