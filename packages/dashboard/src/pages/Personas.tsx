import { DEFAULT_MISSION_TIMEOUT_MINUTES, type FleetEntry, Persona } from '@roverqa/shared';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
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

  useEffect(() => {
    if (window.location.hash === '#fleet') document.getElementById('fleet')?.scrollIntoView();
  }, []);

  return (
    <>
      <PageHead
        title="Personas & fleet"
        sub="Who the agents pretend to be, and how many of them run"
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => {
              const p = blankPersona();
              p.id = personaIdFor(
                p.name,
                personas.map((x) => x.id),
              );
              setSelected(p.id);
              setDraft(p);
              setIsNew(true);
            }}
          >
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
      {projectId && <FleetLauncher projectId={projectId} personas={personas} />}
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

let rowKey = 0;
const nextKey = () => ++rowKey;

interface FleetRow {
  key: number;
  persona_id: string;
  kind: 'discovery' | 'mission';
  minutes: number;
  goal: string;
  count: number;
}

/** Fleet rows → contract FleetEntry[]. */
export function toFleet(rows: readonly Omit<FleetRow, 'key'>[]): FleetEntry[] {
  return rows.map((r) =>
    r.kind === 'mission'
      ? {
          persona_id: r.persona_id,
          count: r.count,
          mode: {
            kind: 'mission',
            goal: r.goal.trim(),
            timeout_minutes: r.minutes || DEFAULT_MISSION_TIMEOUT_MINUTES,
            no_timeout_acknowledged: false,
          },
        }
      : {
          persona_id: r.persona_id,
          count: r.count,
          mode: { kind: 'discovery', end: { kind: 'duration', minutes: r.minutes }, randomness: 0.15 },
        },
  );
}

function FleetLauncher({ projectId, personas }: { projectId: string; personas: Persona[] }) {
  const navigate = useNavigate();
  const [rows, setRows] = useState<FleetRow[]>([]);
  const [build, setBuild] = useState('');
  const [changelog, setChangelog] = useState('');
  const start = useM('startRun', ['listRuns']);
  const split = useM('splitChangelog');

  useEffect(() => {
    if (!rows.length && personas[0])
      setRows([{ key: nextKey(), persona_id: personas[0].id, kind: 'discovery', minutes: 60, goal: '', count: 1 }]);
  }, [rows.length, personas]);

  const upd = (i: number, patch: Partial<FleetRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const invalid = !rows.length || rows.some((r) => r.count < 1 || (r.kind === 'mission' ? !r.goal.trim() : r.minutes < 1));
  const agents = rows.reduce((n, r) => n + r.count, 0);
  const instances = useQ('listAppInstances', { params: { project_id: projectId } });
  const discoveryApps = instances.data?.instances.filter((i) => i.instance.serves !== 'verification').length ?? null;

  return (
    <Card title="Fleet · start a run" testId="fleet" style={{ scrollMarginTop: 24 }}>
      <div id="fleet" />
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: '24%' }}>Persona</th>
            <th style={{ width: 130 }}>Mode</th>
            <th>Goal</th>
            <th style={{ width: 110 }}>Minutes</th>
            <th style={{ width: 80 }}>Agents</th>
            <th style={{ width: 40 }} />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.key}>
              <td>
                <select
                  className="select"
                  style={{ width: '95%' }}
                  value={r.persona_id}
                  onChange={(e) => upd(i, { persona_id: e.target.value })}
                >
                  {personas.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <select className="select" value={r.kind} onChange={(e) => upd(i, { kind: e.target.value as FleetRow['kind'] })}>
                  <option value="discovery">Discovery</option>
                  <option value="mission">Mission</option>
                </select>
              </td>
              <td>
                {r.kind === 'mission' ? (
                  <input
                    className="input"
                    style={{ width: '98%' }}
                    placeholder="e.g. try to break filtering on the task list"
                    value={r.goal}
                    onChange={(e) => upd(i, { goal: e.target.value })}
                  />
                ) : (
                  <span className="muted">Explore least-visited screens first</span>
                )}
              </td>
              <td>
                <input
                  className="input"
                  style={{ width: 90 }}
                  type="number"
                  min={1}
                  value={r.minutes}
                  onChange={(e) => upd(i, { minutes: Number(e.target.value) })}
                />
              </td>
              <td>
                <input
                  className="input"
                  style={{ width: 64 }}
                  type="number"
                  min={1}
                  max={64}
                  value={r.count}
                  onChange={(e) => upd(i, { count: Number(e.target.value) })}
                />
              </td>
              <td>
                <button
                  type="button"
                  className="btn sm"
                  aria-label="Remove row"
                  onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="form-grid" style={{ marginTop: 16 }}>
        <label className="field full">
          Changelog (optional) · split into one mission per change
          <textarea
            className="textarea"
            rows={3}
            value={changelog}
            onChange={(e) => setChangelog(e.target.value)}
            placeholder="- New filter for assignee&#10;- Invite dialog validates email"
          />
        </label>
        <label className="field">
          Build id (optional)
          <input className="input" value={build} onChange={(e) => setBuild(e.target.value)} placeholder="e.g. v1.4.0 or an image tag" />
        </label>
      </div>
      <ErrorNote error={start.error ?? split.error} />
      <div className="row" style={{ marginTop: 16 }}>
        <button
          type="button"
          className="btn"
          onClick={() =>
            personas[0] &&
            setRows((rs) => [...rs, { key: nextKey(), persona_id: personas[0]!.id, kind: 'discovery', minutes: 60, goal: '', count: 1 }])
          }
        >
          Add row
        </button>
        <button
          type="button"
          className="btn"
          disabled={!changelog.trim() || split.isPending}
          onClick={() =>
            split.mutate(
              { params: { project_id: projectId }, body: { changelog } },
              {
                onSuccess: (r) =>
                  setRows((rs) => [
                    ...rs,
                    ...r.missions.map((m) => ({
                      key: nextKey(),
                      persona_id: personas[0]?.id ?? '',
                      kind: 'mission' as const,
                      minutes: DEFAULT_MISSION_TIMEOUT_MINUTES,
                      goal: m.goal,
                      count: 1,
                    })),
                  ]),
              },
            )
          }
        >
          Split into missions
        </button>
        <span style={{ flex: 1 }} />
        {discoveryApps !== null && instances.data?.mode !== 'inside_agent' && (discoveryApps === 1 || agents > discoveryApps) && (
          <span className="notice warn" data-testid="fleet-app-instances">
            {discoveryApps === 1
              ? 'One app URL: jobs run one at a time. Add app instances in Settings › Target app to run them in parallel.'
              : `${discoveryApps} app instances: at most ${discoveryApps} jobs run at once, the rest wait.`}
          </span>
        )}
        <span className="meta">
          {agents} agent{agents === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          className="btn primary"
          disabled={invalid || start.isPending}
          onClick={() =>
            start.mutate(
              {
                params: { project_id: projectId },
                body: { fleet: toFleet(rows), build_id: build.trim() || null, changelog: changelog.trim() || null },
              },
              { onSuccess: () => navigate('/live') },
            )
          }
        >
          Start run
        </button>
      </div>
    </Card>
  );
}
