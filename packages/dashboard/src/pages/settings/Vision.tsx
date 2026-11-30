// Settings › Vision models: the OpenAI-compatible vision endpoints agents call, with "Test connection" (reachable,
// instruct model, context ≥ 24k, locate latency).
import { KNOWN_MODEL_FAMILIES, MIN_VISION_CONTEXT_TOKENS, RECOMMENDED_VISION_CONTEXT_TOKENS, type VisionEndpoint } from '@roverqa/shared';
import { useState } from 'react';
import { Badge, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import { visionTestItems } from '../../data/settings-view.js';
import { NumField, SecretRefSelect, Section, SettingsPage } from './common.js';

export function VisionSection() {
  const settings = useQ('getSettings', {});
  const [adding, setAdding] = useState(false);
  const eps = settings.data?.vision_endpoints ?? [];
  return (
    <SettingsPage
      section="vision"
      sub="OpenAI-compatible vision models. Agents call them directly for screen descriptions and clicks."
      actions={
        <button type="button" className="btn" disabled={adding} onClick={() => setAdding(true)}>
          + Add endpoint
        </button>
      }
    >
      {!settings.data && (settings.error ? <ErrorNote error={settings.error} /> : <Loading />)}
      {adding && <VisionEndpointCard endpointId={null} onDone={() => setAdding(false)} />}
      {eps.map((ep) => (
        <VisionEndpointCard key={ep.id} endpointId={ep.id} />
      ))}
      {settings.data && <RolesCard />}
    </SettingsPage>
  );
}

const newEndpoint = (n: number): VisionEndpoint => ({
  id: `vep_new${String(n).padStart(4, '0')}`,
  name: 'Vision endpoint',
  base_url: 'http://localhost:8000/v1',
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

/** Editor for one endpoint (`endpointId` null = a new one), in Settings, Health and the setup wizard. */
export function VisionEndpointCard({
  endpointId,
  compact = false,
  title,
  onDone,
}: {
  endpointId: string | null;
  compact?: boolean;
  title?: string;
  onDone?: () => void;
}) {
  const settings = useQ('getSettings', {});
  const all = settings.data?.vision_endpoints ?? [];
  const saved = all.find((e) => e.id === endpointId);
  const [draft, setDraft] = useState<VisionEndpoint | null>(null);
  const ep = draft ?? saved ?? (endpointId === null ? newEndpoint(all.length + 1) : undefined);
  const dirty = endpointId === null || (draft !== null && JSON.stringify(draft) !== JSON.stringify(saved));
  const save = useM('updateSettings');
  const health = useQ('getVisionHealth', saved ? { params: { endpoint_id: saved.id } } : null);
  if (!ep) return null;
  const set = <K extends keyof VisionEndpoint>(k: K, v: VisionEndpoint[K]) => setDraft({ ...ep, [k]: v });

  const persist = (then?: () => void) =>
    save.mutate(
      { body: { vision_endpoints: saved ? all.map((e) => (e.id === ep.id ? ep : e)) : [...all, ep] } },
      {
        onSuccess: () => {
          setDraft(null);
          onDone?.();
          then?.();
        },
      },
    );
  const test = () => (dirty ? persist(() => health.refetch()) : health.refetch());
  const h = health.data;
  const testing = health.isFetching || save.isPending;
  const badge = !h ? null : h.reachable ? (h.busy ? ['Busy', 'warn'] : ['Running', 'accent']) : ['Unreachable', 'danger'];

  return (
    <Section
      title={title ?? (compact ? 'Vision endpoint' : endpointId === null ? 'New endpoint' : ep.name)}
      testId="vision-endpoint"
      right={badge && <Badge tone={badge[1] as 'accent'}>{badge[0]}</Badge>}
    >
      <div className="vision-form">
        {!compact && (
          <label className="field">
            Name
            <input className="input" value={ep.name} onChange={(e) => set('name', e.target.value)} />
          </label>
        )}
        <label className="field">
          Base URL
          <input className="input mono" value={ep.base_url} onChange={(e) => set('base_url', e.target.value)} />
        </label>
        <label className="field">
          Model
          <input className="input mono" value={ep.model} onChange={(e) => set('model', e.target.value)} />
        </label>
        <div className="field">
          API key
          <SecretRefSelect label="API key" value={ep.api_key_ref} onChange={(v) => set('api_key_ref', v)} />
        </div>
        <div className="form-grid">
          <label className="field">
            Family
            <select className="select mono" value={ep.family} onChange={(e) => set('family', e.target.value)}>
              {[...new Set([...KNOWN_MODEL_FAMILIES, ep.family])].map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </label>
          <NumField
            label="Max parallel"
            min={1}
            value={ep.max_concurrent_agents}
            onChange={(v) => set('max_concurrent_agents', v ?? 1)}
            hint="Jobs on this endpoint at once; more wait in the queue or use the fallback"
          />
          {!compact && (
            <>
              <NumField
                label="Server context (tokens)"
                min={1}
                value={ep.max_context_tokens}
                onChange={(v) => set('max_context_tokens', v ?? MIN_VISION_CONTEXT_TOKENS)}
                hint={`≥ ${MIN_VISION_CONTEXT_TOKENS} required, ${RECOMMENDED_VISION_CONTEXT_TOKENS} recommended`}
              />
              <label className="field">
                Fallback endpoint
                <select
                  className="select"
                  value={ep.fallback_endpoint_id ?? ''}
                  onChange={(e) => set('fallback_endpoint_id', e.target.value || null)}
                >
                  <option value="">None</option>
                  {all
                    .filter((x) => x.id !== ep.id)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
                <span className="field-hint">New jobs use it while this endpoint fails its health check or is full</span>
              </label>
            </>
          )}
        </div>
        {ep.max_context_tokens < MIN_VISION_CONTEXT_TOKENS && (
          <div className="notice danger">Context below {MIN_VISION_CONTEXT_TOKENS} tokens overflows on Midscene re-planning.</div>
        )}
        <div role="status">{h && <LastTest health={h} />}</div>
        <ErrorNote error={save.error ?? health.error} />
        <div className="row section-actions">
          {saved ? (
            <button type="button" className="btn" disabled={testing} onClick={test}>
              {testing ? 'Testing…' : dirty ? 'Save & test' : 'Test connection'}
            </button>
          ) : (
            <span className="meta">Save to test the connection.</span>
          )}
          <button type="button" className="btn primary" disabled={!dirty || save.isPending} onClick={() => persist()}>
            Save
          </button>
          {endpointId === null && onDone && (
            <button type="button" className="btn" onClick={onDone}>
              Cancel
            </button>
          )}
        </div>
      </div>
    </Section>
  );
}

/** The result of the endpoint's last "Test connection", inside an always-present status region so a new one is read out. */
function LastTest({ health: h }: { health: Parameters<typeof visionTestItems>[0] }) {
  return (
    <div className="last-test" data-testid="vision-test">
      <span className="meta">Last test</span>
      <div className="test-items">
        {visionTestItems(h).map((t) => (
          <span key={t.label} className={t.ok == null ? 'muted' : t.ok ? 'c-accent' : 'c-danger'}>
            {t.ok == null ? '?' : t.ok ? '✓' : '✗'} {t.label}
          </span>
        ))}
      </div>
      {h.problems.map((p) => (
        <div key={p} className="c-danger meta">
          {p}
        </div>
      ))}
    </div>
  );
}

/** Which endpoint serves screen descriptions (insight) and clicks (locate) for the current project. */
function RolesCard() {
  const settings = useQ('getSettings', {});
  const projectId = useProjectId();
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null).data;
  const update = useM('updateProject');
  const eps = settings.data?.vision_endpoints ?? [];
  if (!project || eps.length < 2) return null;
  const roles = project.vision_roles;
  return (
    <Section title={`Roles · ${project.name}`}>
      <div className="form-grid">
        <label className="field">
          Screen descriptions (insight)
          <select
            className="select"
            value={roles.insight_endpoint_id}
            onChange={(e) =>
              update.mutate({
                params: { project_id: project.id },
                body: { vision_roles: { ...roles, insight_endpoint_id: e.target.value } },
              })
            }
          >
            {eps.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Clicks (locate)
          <select
            className="select"
            value={roles.locate_endpoint_id ?? ''}
            onChange={(e) =>
              update.mutate({
                params: { project_id: project.id },
                body: { vision_roles: { ...roles, locate_endpoint_id: e.target.value || null } },
              })
            }
          >
            <option value="">Same as insight</option>
            {eps.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorNote error={update.error} />
    </Section>
  );
}
