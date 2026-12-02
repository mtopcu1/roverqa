// Settings › Vision models: the OpenAI-compatible vision endpoints agents call, with "Test connection" (reachable,
// instruct model, context ≥ 24k, locate latency).
import { KNOWN_MODEL_FAMILIES, MIN_VISION_CONTEXT_TOKENS, RECOMMENDED_VISION_CONTEXT_TOKENS, type VisionEndpoint } from '@roverqa/shared';
import { useState } from 'react';
import { Badge, ErrorNote, Loading } from '../../components/ui.js';
import { useM, useProjectId, useQ } from '../../data/hooks.js';
import { visionTestItems } from '../../data/settings-view.js';
import { Field, FieldScope, FormError, NumField, SecretRefSelect, Section, SettingsPage, TextField } from './common.js';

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
  min_balance_usd: 1,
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
  const index = `vision_endpoints.${saved ? all.indexOf(saved) : all.length}`;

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
      <FieldScope error={save.error}>
        <div className="vision-form">
          <EndpointFields ep={ep} set={set} others={all.filter((x) => x.id !== ep.id)} compact={compact} at={index} />
          <div role="status">{h && <LastTest health={h} />}</div>
          <FormError error={save.error ?? health.error} />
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
      </FieldScope>
    </Section>
  );
}

/** The endpoint's fields; `at` is its path in the saved list (`vision_endpoints.0`) so a rejected value is marked. */
function EndpointFields({
  ep,
  set,
  others,
  compact,
  at,
}: {
  ep: VisionEndpoint;
  set: <K extends keyof VisionEndpoint>(k: K, v: VisionEndpoint[K]) => void;
  others: readonly VisionEndpoint[];
  compact: boolean;
  at: string;
}) {
  return (
    <>
      {!compact && <TextField label="Name" path={`${at}.name`} value={ep.name} onChange={(v) => set('name', v)} />}
      <TextField label="Base URL" path={`${at}.base_url`} mono value={ep.base_url} onChange={(v) => set('base_url', v)} />
      <TextField label="Model" path={`${at}.model`} mono value={ep.model} onChange={(v) => set('model', v)} />
      <Field label="API key" path={`${at}.api_key_ref`} group>
        {(a11y) => <SecretRefSelect label="API key" a11y={a11y} value={ep.api_key_ref} onChange={(v) => set('api_key_ref', v)} />}
      </Field>
      <div className="form-grid">
        <Field label="Family" path={`${at}.family`}>
          {(a11y) => (
            <select className="select mono" {...a11y} value={ep.family} onChange={(e) => set('family', e.target.value)}>
              {[...new Set([...KNOWN_MODEL_FAMILIES, ep.family])].map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          )}
        </Field>
        <NumField
          label="Max parallel"
          path={`${at}.max_concurrent_agents`}
          min={1}
          value={ep.max_concurrent_agents}
          onChange={(v) => set('max_concurrent_agents', v ?? 1)}
          hint="Jobs on this endpoint at once; more wait in the queue or use the fallback"
        />
        {!compact && (
          <>
            <NumField
              label="Server context (tokens)"
              path={`${at}.max_context_tokens`}
              min={1}
              value={ep.max_context_tokens}
              onChange={(v) => set('max_context_tokens', v ?? MIN_VISION_CONTEXT_TOKENS)}
              hint={`≥ ${MIN_VISION_CONTEXT_TOKENS} required, ${RECOMMENDED_VISION_CONTEXT_TOKENS} recommended`}
            />
            <NumField
              label="Minimum balance (USD)"
              path={`${at}.min_balance_usd`}
              min={0}
              step={0.5}
              value={ep.min_balance_usd}
              onChange={(v) => set('min_balance_usd', v ?? 0)}
              hint="Launch warns below it; at 0 or less, the run is refused. Only for providers that report a balance."
            />
            <Field
              label="Fallback endpoint"
              path={`${at}.fallback_endpoint_id`}
              hint="New jobs use it while this endpoint fails its health check or is full"
            >
              {(a11y) => (
                <select
                  className="select"
                  {...a11y}
                  value={ep.fallback_endpoint_id ?? ''}
                  onChange={(e) => set('fallback_endpoint_id', e.target.value || null)}
                >
                  <option value="">None</option>
                  {others.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </>
        )}
      </div>
      {ep.max_context_tokens < MIN_VISION_CONTEXT_TOKENS && (
        <div className="notice danger">Context below {MIN_VISION_CONTEXT_TOKENS} tokens overflows on Midscene re-planning.</div>
      )}
    </>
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
  const setRoles = (patch: Partial<typeof roles>) =>
    update.mutate({ params: { project_id: project.id }, body: { vision_roles: { ...roles, ...patch } } });
  const options = eps.map((x) => (
    <option key={x.id} value={x.id}>
      {x.name}
    </option>
  ));
  return (
    <Section title={`Roles · ${project.name}`}>
      <FieldScope error={update.error}>
        <div className="form-grid">
          <Field label="Screen descriptions (insight)" path="vision_roles.insight_endpoint_id">
            {(a11y) => (
              <select
                className="select"
                {...a11y}
                value={roles.insight_endpoint_id}
                onChange={(e) => setRoles({ insight_endpoint_id: e.target.value })}
              >
                {options}
              </select>
            )}
          </Field>
          <Field label="Clicks (locate)" path="vision_roles.locate_endpoint_id">
            {(a11y) => (
              <select
                className="select"
                {...a11y}
                value={roles.locate_endpoint_id ?? ''}
                onChange={(e) => setRoles({ locate_endpoint_id: e.target.value || null })}
              >
                <option value="">Same as insight</option>
                {options}
              </select>
            )}
          </Field>
        </div>
        <FormError error={update.error} />
      </FieldScope>
    </Section>
  );
}
