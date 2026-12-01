// First-run wizard: control + agent tokens, vision endpoint, Claude (brain), target app, code discovery. The vision,
// brain and target steps use the Settings forms, so both pages ask for the same fields with the same rules.
import { MIN_VISION_CONTEXT_TOKENS, type ProjectConfig } from '@roverqa/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Card, ErrorNote, Loading, PageHead, Table } from '../components/ui.js';
import { fmtDateTime, relTime } from '../data/format.js';
import { invalidateAfter } from '../data/freshness.js';
import { useApi, useM, useNow, useProjectId, useQ } from '../data/hooks.js';
import { BrainForm } from './settings/Brain.js';
import { Credentials } from './settings/Credentials.js';
import { FieldScope, FormError, TextField } from './settings/common.js';
import { githubDefaults } from './settings/GitHub.js';
import { type Target, TargetFields } from './settings/Project.js';
import { VisionEndpointCard } from './settings/Vision.js';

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
              aria-current={k === step ? 'step' : undefined}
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
      <Card
        title="Agent tokens"
        right={<span className="meta">{agents.data?.filter((a) => a.status !== 'offline').length ?? 0} agents connected</span>}
      >
        <Table>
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
        </Table>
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

function VisionStep() {
  const settings = useQ('getSettings', {});
  const current = settings.data?.vision_endpoints[0];
  if (!settings.data) return settings.error ? <ErrorNote error={settings.error} /> : <Loading />;
  return (
    <>
      <p className="secondary" style={{ margin: 0 }}>
        Agents call this model directly for screen descriptions and clicks. Use an instruct (non-thinking) VL model with at least{' '}
        {Math.round(MIN_VISION_CONTEXT_TOKENS / 1024)}k context; vLLM for fleets, Ollama for a single agent. Add more endpoints in{' '}
        <Link to="/settings/vision">Settings › Vision models</Link>.
      </p>
      <VisionEndpointCard key={current?.id ?? 'new'} endpointId={current?.id ?? null} title="2 · Vision endpoint (OpenAI-compatible)" />
    </>
  );
}

function BrainStep() {
  return (
    <>
      <Card title="3 · Claude (brain)">
        <p style={{ marginTop: 0 }}>
          Rover runs the official claude CLI headless on your own subscription. Create the token yourself; Rover never logs in for you.
        </p>
        <ol className="secondary" style={{ paddingLeft: 18, margin: 0 }}>
          <li>
            On any machine where you use claude (your laptop is fine), run <code className="action-code">claude setup-token</code> and copy
            the token it prints.
          </li>
          <li>
            Save it in <Link to="/settings/secrets">Settings › Secrets</Link> as{' '}
            <code className="action-code">CLAUDE_CODE_OAUTH_TOKEN</code>, then pick it as the setup token below.
          </li>
        </ol>
      </Card>
      <BrainForm />
    </>
  );
}

type TargetDraft = Target & Pick<ProjectConfig, 'github'>;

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
        <FieldScope error={update.error ?? create.error}>
          <TargetFields value={d} onChange={setD} />
          <div className="form-grid" style={{ marginTop: 16 }}>
            <TextField
              label="GitHub repo for issues (owner/name)"
              path="github.repo"
              value={d.github?.repo ?? ''}
              placeholder="owner/name"
              onChange={(v) => setD({ ...d, github: v ? { ...(d.github ?? githubDefaults()), repo: v } : null })}
            />
            {/* Evidence goes to a branch of the issue repo: only asked for once there is one. */}
            {d.github && (
              <TextField
                label="Evidence branch"
                path="github.evidence_branch"
                value={d.github.evidence_branch}
                onChange={(v) => d.github && setD({ ...d, github: { ...d.github, evidence_branch: v } })}
              />
            )}
          </div>
          <div className="row" style={{ marginTop: 16 }}>
            <button type="button" className="btn primary" disabled={update.isPending || create.isPending} onClick={save}>
              {project ? 'Save project' : 'Create project'}
            </button>
            {(update.isSuccess || create.isSuccess) && <span className="c-accent">Saved</span>}
          </div>
          <div style={{ marginTop: 12 }}>
            <FormError error={update.error ?? create.error} />
          </div>
        </FieldScope>
      </Card>
      {project && <Credentials projectId={project.id} />}
    </>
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
