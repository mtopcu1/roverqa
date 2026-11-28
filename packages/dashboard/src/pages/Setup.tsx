// First-run wizard: control + agent tokens, vision endpoint, Claude (brain), target app, code discovery.
import {
  KNOWN_MODEL_FAMILIES,
  MIN_VISION_CONTEXT_TOKENS,
  type ProjectConfig,
  RECOMMENDED_VISION_CONTEXT_TOKENS,
  type VisionEndpoint,
} from '@roverqa/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Card, ErrorNote, Loading, PageHead } from '../components/ui.js';
import { fmtDateTime, relTime } from '../data/format.js';
import { invalidateAfter } from '../data/freshness.js';
import { useApi, useM, useNow, useProjectId, useQ } from '../data/hooks.js';

const STEPS = [
  ['control', 'Control & agents'],
  ['vision', 'Vision endpoint'],
  ['brain', 'Claude (brain)'],
  ['target', 'Target app'],
  ['discovery', 'Code discovery'],
] as const;
type StepKey = (typeof STEPS)[number][0];

export function Setup() {
  const [params, setParams] = useSearchParams();
  const step = (params.get('step') ?? 'control') as StepKey;
  const projectId = useProjectId();
  const health = useQ('getHealth', {});
  const settings = useQ('getSettings', {});
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const done: Record<StepKey, boolean> = {
    control: !!health.data?.ok,
    vision: !!settings.data?.vision_endpoints.length,
    brain: false,
    target: !!project.data,
    discovery: false,
  };
  const idx = STEPS.findIndex(([k]) => k === step);
  const next = STEPS[idx + 1];

  return (
    <>
      <PageHead title="Setup" sub="Connect control, the models and your app. You can come back to any step later." />
      <div className="wizard">
        <Card className="wizard-steps" testId="setup-steps">
          {STEPS.map(([k, label], i) => (
            <button
              type="button"
              key={k}
              className={`wizard-step ${k === step ? 'active' : ''} ${done[k] ? 'done' : ''}`}
              onClick={() => setParams({ step: k })}
            >
              <span className="num">{done[k] ? '✓' : i + 1}</span>
              {label}
            </button>
          ))}
        </Card>
        <div className="stack">
          {step === 'control' && <ControlStep />}
          {step === 'vision' && <VisionStep />}
          {step === 'brain' && <BrainStep />}
          {step === 'target' &&
            // The step copies the project into its form once, so it waits for the project and starts over for another.
            (projectId && project.data === undefined ? (
              project.error ? (
                <ErrorNote error={project.error} />
              ) : (
                <Loading what="Loading the project" />
              )
            ) : (
              <TargetStep key={project.data?.id ?? 'new'} project={project.data ?? null} />
            ))}
          {step === 'discovery' && <DiscoveryStep />}
          {next && (
            <div className="row">
              <span style={{ flex: 1 }} />
              <button type="button" className="btn" onClick={() => setParams({ step: next[0] })}>
                Next: {next[1]}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function Check({ ok, warn, children }: { ok: boolean | null; warn?: boolean; children: ReactNode }) {
  return <div className={`notice ${ok == null ? '' : ok ? (warn ? 'warn' : 'ok') : 'danger'}`}>{children}</div>;
}

function ControlStep() {
  const health = useQ('getHealth', {});
  const tokens = useQ('listTokens', {});
  const agents = useQ('listAgents', {});
  const create = useM('createToken');
  const revoke = useM('revokeToken');
  const now = useNow(30_000);
  const [name, setName] = useState('agents');
  const url = window.location.origin;
  return (
    <>
      <Card title="1 · Control URL">
        <p style={{ marginTop: 0 }}>
          Agents dial out to this address over HTTPS. Make sure every test machine can reach it (LAN, Tailscale, reverse proxy or SSH
          tunnel).
        </p>
        <div className="row" style={{ marginBottom: 12 }}>
          <code className="action-code">{url}</code>
        </div>
        {health.data ? (
          <Check ok={health.data.ok}>
            Control answers: version {health.data.version}, protocol v{health.data.protocol_version}.
          </Check>
        ) : (
          <ErrorNote error={health.error} />
        )}
      </Card>
      <Card title="Agent tokens" right={<span className="meta">{agents.data?.length ?? 0} agents connected</span>}>
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Scope</th>
              <th>Created</th>
              <th>Last used</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(tokens.data ?? []).map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td>
                <td>{t.scope}</td>
                <td>{fmtDateTime(t.created_at)}</td>
                <td>{t.revoked_at ? <span className="c-danger">revoked</span> : relTime(t.last_used_at, now)}</td>
                <td style={{ textAlign: 'right' }}>
                  {!t.revoked_at && (
                    <button type="button" className="btn sm" onClick={() => revoke.mutate({ params: { token_id: t.id } })}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row" style={{ marginTop: 12 }}>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" />
          <button
            type="button"
            className="btn primary"
            disabled={!name.trim() || create.isPending}
            onClick={() => create.mutate({ body: { name: name.trim(), scope: 'agent' } })}
          >
            Create agent token
          </button>
        </div>
        {create.data && (
          <div className="stack" style={{ marginTop: 12, gap: 8 }}>
            <Check ok warn>
              Copy the token now. It is shown only once.
            </Check>
            <pre className="action-code" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
              {`ROVERQA_CONTROL_URL=${url}\nROVERQA_AGENT_TOKEN=${create.data.secret}`}
            </pre>
          </div>
        )}
        <ErrorNote error={create.error ?? revoke.error ?? tokens.error} />
      </Card>
    </>
  );
}

const blankEndpoint = (): VisionEndpoint => ({
  id: 'vep_main',
  name: 'Local GPU (vLLM)',
  base_url: 'http://gpu-host:8000/v1',
  api_key_ref: 'secret:VISION_API_KEY',
  model: 'qwen3-vl-8b-instruct',
  family: 'qwen3-vl',
  max_context_tokens: RECOMMENDED_VISION_CONTEXT_TOKENS,
  max_image: { width: 1920, height: 1080 },
  max_concurrent_agents: 2,
  thinking: 'disabled',
  fallback_endpoint_id: null,
  request_timeout_ms: 180_000,
  keep_warm: true,
});

function VisionStep() {
  const settings = useQ('getSettings', {});
  const current = settings.data?.vision_endpoints[0];
  return current || settings.data ? (
    <VisionForm key={current?.id ?? 'new'} initial={current ?? blankEndpoint()} />
  ) : (
    <ErrorNote error={settings.error} />
  );
}

function VisionForm({ initial }: { initial: VisionEndpoint }) {
  const [ep, setEp] = useState(initial);
  const save = useM('updateSettings');
  const [testing, setTesting] = useState(false);
  const health = useQ('getVisionHealth', testing ? { params: { endpoint_id: ep.id } } : null);
  const settings = useQ('getSettings', {});
  const set = <K extends keyof VisionEndpoint>(k: K, v: VisionEndpoint[K]) => setEp((c) => ({ ...c, [k]: v }));
  const h = health.data;
  const others = settings.data?.vision_endpoints.filter((e) => e.id !== ep.id) ?? [];

  return (
    <Card title="2 · Vision endpoint (OpenAI-compatible)">
      <p style={{ marginTop: 0 }} className="secondary">
        Agents call this model directly for screen descriptions and clicks. Use an instruct (non-thinking) VL model with at least{' '}
        {Math.round(MIN_VISION_CONTEXT_TOKENS / 1024)}k context; vLLM for fleets, Ollama for a single agent.
      </p>
      <div className="form-grid">
        <label className="field">
          Name
          <input className="input" value={ep.name} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          Base URL (ends in /v1)
          <input className="input" value={ep.base_url} onChange={(e) => set('base_url', e.target.value)} />
        </label>
        <label className="field">
          Model
          <input className="input" value={ep.model} onChange={(e) => set('model', e.target.value)} />
        </label>
        <label className="field">
          Model family
          <select className="select" value={ep.family} onChange={(e) => set('family', e.target.value)}>
            {[...new Set([...KNOWN_MODEL_FAMILIES, ep.family])].map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          API key reference (secret:NAME from Settings › Secrets, or env:NAME)
          <input className="input" value={ep.api_key_ref} onChange={(e) => set('api_key_ref', e.target.value)} />
        </label>
        <label className="field">
          Server context (tokens)
          <input
            className="input"
            type="number"
            value={ep.max_context_tokens}
            onChange={(e) => set('max_context_tokens', Number(e.target.value))}
          />
        </label>
        <label className="field">
          Max concurrent agents
          <input
            className="input"
            type="number"
            min={1}
            value={ep.max_concurrent_agents}
            onChange={(e) => set('max_concurrent_agents', Number(e.target.value))}
          />
        </label>
      </div>
      {ep.max_context_tokens < MIN_VISION_CONTEXT_TOKENS && (
        <div style={{ marginTop: 12 }}>
          <Check ok={false}>Context below {MIN_VISION_CONTEXT_TOKENS} tokens overflows on Midscene re-planning.</Check>
        </div>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        <button
          type="button"
          className="btn primary"
          disabled={save.isPending}
          onClick={() => save.mutate({ body: { vision_endpoints: [ep, ...others] } }, { onSuccess: () => setTesting(false) })}
        >
          Save endpoint
        </button>
        <button type="button" className="btn" onClick={() => (testing ? health.refetch() : setTesting(true))} disabled={health.isFetching}>
          {health.isFetching ? 'Testing…' : 'Test endpoint'}
        </button>
      </div>
      <div className="stack" style={{ marginTop: 12, gap: 8 }}>
        <ErrorNote error={save.error ?? health.error} />
        {h && (
          <>
            <Check ok={h.reachable && !h.busy}>
              {h.reachable
                ? `Reachable · ${h.latency_ms ?? '?'} ms · ${h.active_agents} agents using it${h.busy ? ' · busy' : ''}`
                : 'Not reachable'}
            </Check>
            {h.context_tokens != null && (
              <Check ok={h.context_tokens >= MIN_VISION_CONTEXT_TOKENS} warn={h.context_tokens < RECOMMENDED_VISION_CONTEXT_TOKENS}>
                Context {h.context_tokens} tokens (≥ {MIN_VISION_CONTEXT_TOKENS} required, {RECOMMENDED_VISION_CONTEXT_TOKENS} recommended)
              </Check>
            )}
            {h.thinking_detected != null && (
              <Check ok={!h.thinking_detected}>
                {h.thinking_detected ? 'The model thinks: use the instruct variant.' : 'No thinking detected.'}
              </Check>
            )}
            {h.problems.map((p) => (
              <Check key={p} ok={false}>
                {p}
              </Check>
            ))}
          </>
        )}
      </div>
    </Card>
  );
}

function BrainStep() {
  const api = useApi();
  const settings = useQ('getSettings', {});
  const save = useM('updateSettings');
  const brain = settings.data?.brain;
  const [model, setModel] = useState<string | null>(null);
  const [cutoff, setCutoff] = useState<number | null>(null);
  const check = useQuery({
    queryKey: ['checkBrain'],
    queryFn: () => api.call('checkBrain'),
    enabled: false,
    retry: false,
  });
  const c = check.data;
  return (
    <Card title="3 · Claude (brain)">
      <p style={{ marginTop: 0 }}>
        Rover runs the official claude CLI headless on your own subscription. Create the token yourself; Rover never logs in for you.
      </p>
      <ol className="secondary" style={{ paddingLeft: 18, margin: '0 0 12px' }}>
        <li>
          On any machine where you use claude (your laptop is fine), run <code className="action-code">claude setup-token</code> and copy
          the token it prints.
        </li>
        <li>
          Save it in <Link to="/settings/secrets">Settings › Secrets</Link> as <code className="action-code">CLAUDE_CODE_OAUTH_TOKEN</code>.
        </li>
      </ol>
      <div className="notice warn" style={{ marginBottom: 16 }}>
        This uses your personal Claude login. You are responsible for staying within Anthropic's terms.
      </div>
      {brain && (
        <div className="form-grid">
          <label className="field">
            Model
            <input className="input" value={model ?? brain.model} onChange={(e) => setModel(e.target.value)} />
          </label>
          <label className="field">
            Context cutoff (tokens) · window {brain.context_window_tokens}
            <input
              className="input"
              type="number"
              value={cutoff ?? brain.session_cutoff_tokens}
              onChange={(e) => setCutoff(Number(e.target.value))}
            />
          </label>
        </div>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        <button
          type="button"
          className="btn primary"
          disabled={!brain || save.isPending}
          onClick={() =>
            brain &&
            save.mutate({
              body: { brain: { ...brain, model: model ?? brain.model, session_cutoff_tokens: cutoff ?? brain.session_cutoff_tokens } },
            })
          }
        >
          Save
        </button>
        <button type="button" className="btn" disabled={check.isFetching} onClick={() => check.refetch()}>
          {check.isFetching ? 'Checking…' : 'Check Claude CLI'}
        </button>
      </div>
      <div className="stack" style={{ marginTop: 12, gap: 8 }}>
        <ErrorNote error={save.error ?? check.error} />
        {c && (
          <>
            <Check ok={c.cli_found}>
              {c.cli_found ? `claude CLI found · ${c.cli_version ?? 'unknown version'}` : 'claude CLI not found on control'}
            </Check>
            <Check ok={c.token_present}>{c.token_present ? 'Setup token present' : 'CLAUDE_CODE_OAUTH_TOKEN is not set'}</Check>
            {c.auth_ok != null && <Check ok={c.auth_ok}>{c.auth_ok ? `Test call with ${c.model} succeeded` : 'Test call failed'}</Check>}
            {c.problems.map((p) => (
              <Check key={p} ok={false}>
                {p}
              </Check>
            ))}
          </>
        )}
      </div>
    </Card>
  );
}

type TargetDraft = Pick<ProjectConfig, 'name' | 'target' | 'pinning' | 'github' | 'known_limits'>;

function TargetStep({ project }: { project: ProjectConfig | null }) {
  const initial: TargetDraft = project ?? {
    name: 'My app',
    target: { platform: 'web', start_command: 'npm start', ready: { kind: 'url', url: 'http://localhost:3000/' }, reset_command: null },
    pinning: { frozen_clock: null, data_seed: null, expected_to_vary: [] },
    github: null,
    known_limits: [],
  };
  const [d, setD] = useState<TargetDraft>(initial);
  const update = useM('updateProject');
  const create = useM('createProject');
  const settings = useQ('getSettings', {});
  const t = d.target;
  const setT = (patch: Partial<TargetDraft['target']>) =>
    setD((c) => ({ ...c, target: { ...c.target, ...patch } as TargetDraft['target'] }));

  const save = () => {
    if (project) update.mutate({ params: { project_id: project.id }, body: d });
    else {
      const ep = settings.data?.vision_endpoints[0]?.id ?? 'vep_main';
      create.mutate({ body: { ...d, personas: [], vision_roles: { insight_endpoint_id: ep, locate_endpoint_id: null } } });
    }
  };

  return (
    <>
      <Card title="4 · Target app">
        <div className="form-grid">
          <label className="field">
            Project name
            <input className="input" value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
          </label>
          <label className="field">
            Platform
            <select
              className="select"
              value={t.platform}
              onChange={(e) => setT({ platform: e.target.value as TargetDraft['target']['platform'] })}
            >
              <option value="web">Web</option>
              <option value="linux-desktop">Linux desktop</option>
              <option value="windows-desktop">Windows desktop</option>
            </select>
          </label>
          <label className="field">
            Start command (APP_START)
            <input className="input mono" value={t.start_command ?? ''} onChange={(e) => setT({ start_command: e.target.value || null })} />
          </label>
          <label className="field">
            {t.ready.kind === 'url' ? 'Ready when this URL answers' : 'Ready when this window title appears'}
            <input
              className="input mono"
              value={t.ready.kind === 'url' ? t.ready.url : t.ready.title}
              onChange={(e) =>
                setT({
                  ready: t.ready.kind === 'url' ? { kind: 'url', url: e.target.value } : { kind: 'window_title', title: e.target.value },
                })
              }
            />
          </label>
          <label className="field">
            GitHub repo for issues (owner/name)
            <input
              className="input"
              value={d.github?.repo ?? ''}
              placeholder="owner/name"
              onChange={(e) =>
                setD({
                  ...d,
                  github: e.target.value
                    ? {
                        repo: e.target.value,
                        evidence_branch: d.github?.evidence_branch ?? 'rover-evidence',
                        labels: d.github?.labels ?? ['rover-qa'],
                        token_ref: d.github?.token_ref ?? 'secret:GITHUB_TOKEN',
                      }
                    : null,
                })
              }
            />
          </label>
          {/* Evidence goes to a branch of the issue repo: only asked for once there is one. */}
          {d.github && (
            <label className="field">
              Evidence branch
              <input
                className="input"
                value={d.github.evidence_branch}
                onChange={(e) => d.github && setD({ ...d, github: { ...d.github, evidence_branch: e.target.value } })}
              />
            </label>
          )}
          <label className="field">
            Frozen app clock (ISO, optional)
            <input
              className="input mono"
              value={d.pinning.frozen_clock ?? ''}
              placeholder="2026-01-15T09:00:00.000Z"
              onChange={(e) => setD({ ...d, pinning: { ...d.pinning, frozen_clock: e.target.value || null } })}
            />
          </label>
          <label className="field">
            Data seed (optional)
            <input
              className="input mono"
              value={d.pinning.data_seed ?? ''}
              onChange={(e) => setD({ ...d, pinning: { ...d.pinning, data_seed: e.target.value || null } })}
            />
          </label>
          <label className="field full">
            Known limits (one per line; matching suspects are never filed)
            <textarea
              className="textarea"
              rows={3}
              value={d.known_limits.join('\n')}
              onChange={(e) => setD({ ...d, known_limits: e.target.value.split('\n').filter((l, i, a) => l.trim() || i === a.length - 1) })}
            />
          </label>
        </div>
        <div className="row" style={{ marginTop: 16 }}>
          <button type="button" className="btn primary" disabled={update.isPending || create.isPending} onClick={save}>
            {project ? 'Save project' : 'Create project'}
          </button>
          {(update.isSuccess || create.isSuccess) && <span className="c-accent">Saved</span>}
        </div>
        <div style={{ marginTop: 12 }}>
          <ErrorNote error={update.error ?? create.error} />
        </div>
      </Card>
      {project && <Credentials projectId={project.id} />}
    </>
  );
}

export function Credentials({ projectId }: { projectId: string }) {
  const list = useQ('listCredentials', { params: { project_id: projectId } });
  const put = useM('putCredential');
  const del = useM('deleteCredential');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  return (
    <Card title="Test credentials" right={<span className="meta">referenced as {'{{cred:name}}'} · values are write-only</span>}>
      <table className="table">
        <tbody>
          {(list.data ?? []).map((c) => (
            <tr key={c.name}>
              <td className="mono">{c.name}</td>
              <td className="secondary">{c.description}</td>
              <td>{c.mask_in_screenshots ? 'masked in screenshots' : 'visible'}</td>
              <td style={{ textAlign: 'right' }}>
                <button type="button" className="btn sm" onClick={() => del.mutate({ params: { project_id: projectId, name: c.name } })}>
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 12 }}>
        <input className="input mono" placeholder="name, e.g. admin.password" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="input" type="password" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} />
        <button
          type="button"
          className="btn"
          disabled={!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name) || !value || put.isPending}
          onClick={() =>
            put.mutate(
              { params: { project_id: projectId, name }, body: { value, description: '', mask_in_screenshots: true } },
              {
                onSuccess: () => {
                  setName('');
                  setValue('');
                },
              },
            )
          }
        >
          Add credential
        </button>
      </div>
      <div style={{ marginTop: 8 }}>
        <ErrorNote error={put.error ?? del.error ?? list.error} />
      </div>
    </Card>
  );
}

function DiscoveryStep() {
  const api = useApi();
  const qc = useQueryClient();
  const projectId = useProjectId();
  const [source, setSource] = useState('');
  const status = useQuery({
    queryKey: ['getCodeDiscovery', projectId],
    queryFn: () => api.call('getCodeDiscovery', { params: { project_id: projectId! } }),
    enabled: !!projectId,
    retry: false,
    refetchInterval: (q) => (q.state.data?.status === 'running' || q.state.data?.status === 'queued' ? 2000 : false),
  });
  const [startError, setStartError] = useState<unknown>(null);
  const s = status.data;
  const start = async () => {
    setStartError(null);
    try {
      await api.call('startCodeDiscovery', { params: { project_id: projectId! }, body: { source, notes: null } });
      await invalidateAfter(qc, 'startCodeDiscovery');
    } catch (e) {
      setStartError(e);
    }
  };
  return (
    <Card title="5 · Code discovery (optional)">
      <p style={{ marginTop: 0 }} className="secondary">
        Claude reads your app's code once and drafts a seed map of screens and routes. Exploration then confirms, corrects and extends it.
      </p>
      <div className="row">
        <input
          className="input mono"
          style={{ flex: 1 }}
          placeholder="git URL or a path on the control machine"
          value={source}
          onChange={(e) => setSource(e.target.value)}
        />
        <button type="button" className="btn primary" disabled={!projectId || !source.trim() || s?.status === 'running'} onClick={start}>
          Start discovery
        </button>
      </div>
      <div className="stack" style={{ marginTop: 12, gap: 8 }}>
        <ErrorNote error={startError ?? status.error} />
        {s && s.status !== 'idle' && (
          <Check ok={s.status === 'failed' ? false : s.status === 'completed' ? true : null}>
            {s.status === 'completed'
              ? `Done: ${s.screens_found} screens and ${s.routes_found} routes in the seed map.`
              : s.status === 'failed'
                ? `Failed: ${s.error ?? 'unknown error'}`
                : `Discovery ${s.status} on ${s.source ?? 'the repo'}…`}
          </Check>
        )}
        {s?.status === 'completed' && (
          <Link to="/map" className="btn" style={{ alignSelf: 'flex-start' }}>
            Review the seed map
          </Link>
        )}
      </div>
    </Card>
  );
}
