// Step viewer shared by the live feed and run replay: screenshot with the click marker, the brain's thinking, the
// action, what the vision model saw, and the step list with expandable sub-steps. Where the engine reads what each act
// did, the rows carry it too and the selected step shows its before and after frames and what changed.
import type { ActEffect, Step } from '@roverqa/shared';
import { useState } from 'react';
import { seesChips, shotFor } from '../data/derive.js';
import { fmtClock, showCredRefs, stepLabel, stepTiming, substepText, toolCall, visibleSubsteps } from '../data/format.js';
import { useApi, useProjectId, useQ } from '../data/hooks.js';
import { EffectFramesCard, StepEffectLine, StepLeadBadges, WhatChangedCard } from './effects/StepEffect.js';
import { BlobImg, Card, chipToggle, Empty } from './ui.js';

function ShotCard({ step, subIndex }: { step: Step | null; subIndex: number | null }) {
  const api = useApi();
  const [view, setView] = useState<'action' | 'after'>('action');
  if (!step) return <Card testId="shot-card">{<Empty>No step yet.</Empty>}</Card>;
  const shot = shotFor(step, subIndex, view);
  const img = shot.image;
  const m = shot.marker;
  const right = m ? 'right' : 'left';
  return (
    <Card testId="shot-card">
      <div className="shot-head">
        <strong style={{ fontWeight: 500 }}>Step {step.seq}</strong>
        <span className="secondary">{step.screen_at_capture.name ?? 'Unknown screen'}</span>
        <span style={{ flex: 1 }} />
        <span className="chips">
          <button type="button" {...chipToggle(view === 'action')} onClick={() => setView('action')} data-testid="shot-view-action">
            Action
          </button>
          <button type="button" {...chipToggle(view === 'after')} onClick={() => setView('after')} data-testid="shot-view-after">
            After
          </button>
        </span>
        <span className="meta">
          {img.width}×{img.height} · {fmtClock(step.started_at)}
        </span>
      </div>
      <div className="shot">
        <img src={api.blobUrl(img.sha256)} alt={`Screenshot of step ${step.seq}`} width={img.width} height={img.height} />
        {m && (
          <>
            {m.rect && (
              <span
                className="click-rect"
                style={{
                  left: `${(m.rect.left / img.width) * 100}%`,
                  top: `${(m.rect.top / img.height) * 100}%`,
                  width: `${(m.rect.width / img.width) * 100}%`,
                  height: `${(m.rect.height / img.height) * 100}%`,
                }}
              />
            )}
            <span
              className="click-marker"
              data-testid="click-marker"
              style={{ left: `${(m.x / img.width) * 100}%`, top: `${(m.y / img.height) * 100}%` }}
            />
            <span
              className="click-label"
              style={
                m.x / img.width < 0.7
                  ? { left: `calc(${(m.x / img.width) * 100}% + 22px)`, top: `${(m.y / img.height) * 100}%` }
                  : { right: `calc(${100 - (m.x / img.width) * 100}% + 22px)`, top: `${(m.y / img.height) * 100}%` }
              }
              data-side={right}
            >
              {m.label}
            </span>
          </>
        )}
      </div>
    </Card>
  );
}

function ThinkingCard({ step }: { step: Step | null }) {
  const projectId = useProjectId();
  const obsId = step?.observation_ids.at(-1);
  const obs = useQ(
    'listObservations',
    step && projectId ? { params: { project_id: projectId }, query: { session_id: step.session_id, limit: 500 } } : null,
  );
  const found = obs.data?.items.find((v) => v.observation.id === obsId)?.observation;
  return (
    <Card title="Thinking (Claude)" style={{ flex: 1 }} testId="thinking-card">
      {step ? (
        <>
          <p style={{ margin: '0 0 4px', maxWidth: 680 }}>
            {step.brain_thought ?? <span className="muted">No reasoning recorded for this step.</span>}
          </p>
          <div className="kv-row">
            <span className="k">Action</span>
            <code className="action-code">{showCredRefs(toolCall(step))}</code>
          </div>
          {step.result.status !== 'ok' && (
            <div className="kv-row">
              <span className="k">Result</span>
              <span className="c-danger">{step.result.error ?? step.result.summary ?? step.result.status}</span>
            </div>
          )}
          <div className="kv-row" style={{ alignItems: 'flex-start' }}>
            <span className="k" style={{ paddingTop: 5 }}>
              Sees
            </span>
            <div className="chips">
              {found ? (
                seesChips(found.description).map((c) => (
                  <span key={c.label} className={`chip static ${c.tone === 'danger' ? 'c-danger' : ''}`}>
                    {c.label}
                  </span>
                ))
              ) : (
                <span className="muted" style={{ paddingTop: 5 }}>
                  {obsId ? 'Loading description…' : 'No description for this step.'}
                </span>
              )}
            </div>
          </div>
        </>
      ) : (
        <Empty>Waiting for the first step.</Empty>
      )}
    </Card>
  );
}

export function StepList({
  steps,
  selectedId,
  subIndex,
  onSelect,
  now,
  effects,
}: {
  steps: Step[];
  selectedId: string | null;
  subIndex: number | null;
  onSelect: (stepId: string, subIndex: number | null) => void;
  now: number;
  /** What each act did, by step id (`useStepEffects`); absent or empty without an engine that offers it. */
  effects?: ReadonlyMap<string, ActEffect>;
}) {
  const ordered = [...steps].sort((a, b) => b.seq - a.seq);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  return (
    <Card title="Steps" className="steps-card" testId="step-list">
      <div className="steps-list">
        {ordered.map((s) => {
          const selected = s.id === selectedId;
          const open = selected && !collapsed.has(s.id);
          const inProgress = s.id === ordered[0]?.id && Date.parse(s.ended_at) > now;
          const subs = visibleSubsteps(s);
          const effect = effects?.get(s.id);
          // The header is the row's one control (select, then fold); the sub-steps are their own buttons beside it.
          return (
            <div key={s.id} className={`step-row ${selected ? 'selected' : ''}`}>
              <button
                type="button"
                className="step-head"
                data-testid="step-head"
                aria-expanded={selected && subs.length > 0 ? open : undefined}
                onClick={() => {
                  if (selected) {
                    setCollapsed((c) => {
                      const n = new Set(c);
                      n.has(s.id) ? n.delete(s.id) : n.add(s.id);
                      return n;
                    });
                  } else onSelect(s.id, null);
                }}
              >
                <span className="step-line">
                  <span className="step-seq">#{s.seq}</span>
                  <span className={`step-tool ${s.tool} ${s.result.status === 'failed' ? 'failed' : ''}`}>{s.tool}</span>
                  <span className="step-instr ellipsis">{showCredRefs(stepLabel(s))}</span>
                  <span className="step-time">{inProgress ? 'in progress' : stepTiming(s)}</span>
                </span>
                <span className="meta step-screen">
                  {s.screen_at_capture.name ?? 'Unknown screen'}
                  {s.screen_at_capture.is_new && <span className="c-accent"> · new</span>}
                </span>
                {effect && <StepEffectLine effect={effect} />}
              </button>
              {effect && <StepLeadBadges effect={effect} />}
              {open && subs.length > 0 && (
                <div className="substeps">
                  {subs.map((x) => (
                    <button
                      type="button"
                      key={x.index}
                      className={`sub ${x.kind === 'action' && x.index === subIndex ? 'selected' : ''} ${x.status === 'failed' || x.kind === 'error' ? 'err' : ''}`}
                      aria-current={x.kind === 'action' && x.index === subIndex ? 'true' : undefined}
                      onClick={() => {
                        if (x.kind === 'action') onSelect(s.id, x.index);
                      }}
                    >
                      {showCredRefs(substepText(x))}
                    </button>
                  ))}
                  {inProgress && <span className="muted">…</span>}
                </div>
              )}
            </div>
          );
        })}
        {!ordered.length && <Empty>No steps yet.</Empty>}
      </div>
    </Card>
  );
}

/** Everything but the step list: the two left-hand cards. */
export function StepDetail({
  step,
  subIndex,
  effects,
}: {
  step: Step | null;
  subIndex: number | null;
  /** What the session's acts did by step, when the engine read them (useStepEffects). */
  effects?: ReadonlyMap<string, ActEffect>;
}) {
  const effect = step ? effects?.get(step.id) : undefined;
  return (
    <div className="feed-left">
      <ShotCard step={step} subIndex={subIndex} />
      <ThinkingCard step={step} />
      {step && effect && (
        <>
          <EffectFramesCard effect={effect} seq={step.seq} />
          <WhatChangedCard effect={effect} />
        </>
      )}
    </div>
  );
}

export { BlobImg };
