// Settings › Data & retention: where control keeps its data, the screen embedder, and what is kept for how long.
import type { EmbedderConfig } from '@roverqa/shared';
import { ErrorNote, Loading } from '../../components/ui.js';
import { useM, useQ } from '../../data/hooks.js';
import { FieldScope, NumField, SaveRow, Section, SettingsPage, TextField, useDraft } from './common.js';

export function DataSection() {
  const health = useQ('getHealthChecks', {}, { refetchInterval: 60_000 });
  const settings = useQ('getSettings', {});
  const save = useM('updateSettings');
  const [e, setE, dirty] = useDraft<EmbedderConfig>(settings.data?.embedder);
  const control = health.data?.checks.find((c) => c.kind === 'control');
  const embedder = health.data?.checks.find((c) => c.kind === 'embedder');
  return (
    <SettingsPage section="data" sub="Where control keeps runs, screenshots and the app map, and how screens are matched.">
      <Section title="Storage" testId="storage">
        {!health.data && (health.error ? <ErrorNote error={health.error} /> : <Loading />)}
        {control && (
          <dl className="kv">
            <dt>Control</dt>
            <dd>{control.detail}</dd>
            <dt>Usage</dt>
            <dd className="mono">{control.metric ?? '—'}</dd>
          </dl>
        )}
        <div className="notice">
          Retention is not configurable yet: control keeps every run, screenshot and finding until you delete the run. Back up the control
          data volume to keep history across reinstalls.
        </div>
      </Section>
      {e && (
        // Limits as in control's EmbedderConfig (thresholds 0-1, at most 10 candidates).
        <Section title="Screen embedder" testId="embedder-form" right={embedder?.metric && <span className="meta">{embedder.metric}</span>}>
          <FieldScope error={save.error}>
            <div className="form-grid">
              <TextField label="Model" path="embedder.model" mono value={e.model} onChange={(v) => setE({ ...e, model: v })} />
              <NumField label="Dimensions" path="embedder.dims" min={1} value={e.dims} onChange={(v) => setE({ ...e, dims: v ?? 1 })} />
              <NumField
                label="Same screen above"
                path="embedder.match_threshold"
                max={1}
                min={0}
                step={0.001}
                value={e.match_threshold}
                onChange={(v) => setE({ ...e, match_threshold: v ?? 0 })}
              />
              <NumField
                label="Grey zone from"
                path="embedder.grey_zone_floor"
                max={1}
                min={0}
                step={0.001}
                value={e.grey_zone_floor}
                onChange={(v) => setE({ ...e, grey_zone_floor: v ?? 0 })}
              />
              <NumField
                label="Grey-zone candidates"
                path="embedder.grey_zone_candidates"
                max={10}
                min={1}
                value={e.grey_zone_candidates}
                onChange={(v) => setE({ ...e, grey_zone_candidates: v ?? 1 })}
              />
              <NumField
                label="Same flow above"
                path="embedder.flow_intent_threshold"
                max={1}
                min={0}
                step={0.01}
                value={e.flow_intent_threshold}
                onChange={(v) => setE({ ...e, flow_intent_threshold: v ?? 0 })}
              />
            </div>
            {e.grey_zone_floor > e.match_threshold && <div className="notice warn">Grey zone must start below the match threshold.</div>}
            <div className="notice warn">Thresholds are calibrated per embedder. Change the model only together with new thresholds.</div>
            <SaveRow
              dirty={dirty && e.grey_zone_floor <= e.match_threshold}
              pending={save.isPending}
              saved={save.isSuccess}
              error={save.error}
              onSave={() => save.mutate({ body: { embedder: e } })}
            />
          </FieldScope>
        </Section>
      )}
    </SettingsPage>
  );
}
