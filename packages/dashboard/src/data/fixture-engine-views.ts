// Fixture engine views: what the sample sessions' acts did, the elements on each screen and a revisit per screen,
// served the way control answers listSessionEffects, listScreenElements, getElement, listScreenRevisits and
// getScreenRevisit while an engine offers them. Derived from the sample steps and screens, so they stay in step with
// the dataset.
import {
  type ActEffect,
  type ElementDetail,
  type ElementDeviation,
  type ElementSummary,
  type ImageRef,
  InputId,
  type Rect,
  type Revisit,
  type RevisitSummary,
  type Screen,
  type Step,
} from '@roverqa/shared';
import { ApiRequestError } from './api.js';
import { sampleLeads } from './fixture-leads.js';
import type { FixtureHandlers } from './fixture-serve.js';

/** The part of the fixture dataset the engine views read. */
export interface EngineViewsData {
  project: { id: string };
  sessions: { id: string }[];
  screens: Screen[];
}

const notFound = (what: string): never => {
  throw new ApiRequestError(404, 'not_found', `${what} not found`);
};

/** The input of a step's act: the id of the step with the prefix of an input. */
const inputOf = (stepId: string) => InputId.parse(`inp_${stepId.slice(4).replace(/[^0-9A-Za-z]/g, '')}`);
const later = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
const shift = (r: Rect, dy: number): Rect => ({ ...r, top: Math.max(0, r.top + dy) });

/** One act step as the engine would describe it: the frame it acted on, the frame after, what it clicked. */
function effectOf(step: Step, all: Step[], leads: ReadonlyMap<string, string[]> = new Map()): ActEffect | null {
  const action = step.substeps.find((x) => x.kind === 'action');
  const frames: ImageRef[] = step.substeps.flatMap((x) => (x.screenshot ? [x.screenshot] : []));
  const before = frames[0];
  if (step.tool !== 'act' || !action || !before) return null;
  const after = frames.at(-1) ?? before;
  const prev = all.filter((s) => s.seq < step.seq).sort((a, b) => b.seq - a.seq)[0];
  const exit = !prev || prev.screen_at_capture.screen_id !== step.screen_at_capture.screen_id;
  const target = action.locate_prompt ?? step.instruction ?? 'the target';
  const acted = action.started_at;
  const clicked = action.rect ?? { left: action.center?.[0] ?? 0, top: action.center?.[1] ?? 0, width: 24, height: 24 };
  const screen = step.screen_at_capture.name ?? 'another screen';
  // Every third act on the same screen reads as unsure, so the dataset shows both kinds of confidence chip.
  const unsure = !exit && step.seq % 3 === 0;
  return {
    input_id: inputOf(step.id),
    step_id: step.id,
    seq: step.seq,
    summary: exit ? `Opened ${screen}` : `Changed ${screen} in place`,
    outcome: exit ? 'exit' : 'local',
    settle: 'settled',
    confidence: unsure ? { score: 0.48, reason_code: 'weak_identity' } : { score: 0.93, reason_code: 'identity_match:0.93' },
    lead_ids: leads.get(inputOf(step.id)) ?? [],
    before,
    after,
    regions: [
      { kind: 'clicked', frame: 'before', rect: clicked, label: target, element_id: `el_${step.id.slice(4)}` },
      ...(exit ? [] : [{ kind: 'changed', frame: 'after' as const, rect: shift(clicked, 48), label: null, element_id: null }]),
    ],
    records: exit
      ? [{ kind: 'navigated', summary: `Went to ${screen}`, element_id: null }]
      : [{ kind: 'content_changed', summary: `Content changed on ${screen}`, element_id: null }],
    timings: { acted_at: acted, first_reaction_at: later(acted, 120), settled_at: later(acted, exit ? 640 : 380) },
    elements: [{ element_id: `el_${step.id.slice(4)}`, label: target, role: 'target' }],
  };
}

const ELEMENT_KINDS = ['button', 'icon', 'row'] as const;

function elementsOf(screen: Screen): ElementSummary[] {
  const base = screen.id.slice(4);
  return ELEMENT_KINDS.map((kind, i) => ({
    element_id: `el_${base}_${kind}`,
    label: kind === 'button' ? `${screen.name} primary action` : kind === 'icon' ? 'Delete' : 'First row',
    kind,
    rect: { left: 80 + i * 40, top: 160 + i * 64, width: kind === 'icon' ? 24 : 320, height: kind === 'row' ? 44 : 32 },
    uses: 12 - i * 4,
    deviations: kind === 'icon' ? 1 : 0,
  }));
}

/** What the engine knows about one element: its uses on the screen, the same kind on the other screens, the sample lead. */
interface ElementContext {
  projectId: string;
  uses: { effect: ActEffect; sessionId: string }[];
  others: Screen[];
  deviation: ElementDeviation | null;
}

function elementDetail(screen: Screen, el: ElementSummary, ctx: ElementContext): ElementDetail {
  const { projectId, uses, others, deviation } = ctx;
  return {
    element_id: el.element_id,
    project_id: projectId,
    screen_id: screen.id,
    label: el.label,
    kind: el.kind,
    image: null,
    identity: [
      { source: 'ocr', value: el.label, score: 0.97 },
      { source: 'agent_description', value: `the ${el.label} ${el.kind ?? 'control'} on ${screen.name}`, score: null },
      { source: 'fingerprint', value: `${el.kind ?? 'control'} ${el.rect?.width ?? 0}×${el.rect?.height ?? 0}`, score: 0.88 },
      ...(el.kind === 'icon' ? [{ source: 'nesting', value: 'icon in row', score: null }] : []),
    ],
    uses: uses.slice(0, 5).map(({ effect: u, sessionId }) => ({
      input_id: u.input_id,
      session_id: sessionId,
      step_id: u.step_id,
      acted_at: u.timings.acted_at,
      effect: u.summary,
      outcome: u.outcome,
      confidence: u.confidence,
    })),
    similar: others.slice(0, 3).map((o, i) => ({
      element_id: `el_${o.id.slice(4)}_${el.kind}`,
      label: elementsOf(o).find((x) => x.kind === el.kind)?.label ?? el.label,
      screen_id: o.id,
      screen_name: o.name,
      score: 0.9 - i * 0.12,
    })),
    patterns: el.kind === 'icon' ? [{ id: `pat_${el.element_id.slice(3)}`, effect: 'removes its row', seen: 12, agreeing: 12 }] : [],
    deviations: el.kind === 'icon' && deviation ? [deviation] : [],
  };
}

/** The screen's revisit; `cause` is a step on it, standing for the act that removed the vanished row. */
function revisitOf(screen: Screen, cause?: Step): { summary: RevisitSummary; revisit: Revisit } | null {
  const image = screen.thumbnail;
  const at = screen.last_seen_at;
  if (!image || !at || screen.visit_count < 2) return null;
  const previous = later(at, -3_600_000);
  const id = `rv_${screen.id.slice(4)}`;
  const visit = (when: string) => ({ at: when, session_id: null, observation_id: null, image });
  return {
    summary: {
      id,
      screen_id: screen.id,
      at,
      session_id: null,
      previous_at: previous,
      changes: { new: 1, vanished: 1, changed: 0, unexplained: 1 },
    },
    revisit: {
      id,
      screen_id: screen.id,
      last: visit(previous),
      this: visit(at),
      changes: [
        {
          kind: 'vanished',
          element_id: `el_${screen.id.slice(4)}_row`,
          label: 'First row',
          last_rect: { left: 80, top: 288, width: 320, height: 44 },
          this_rect: null,
          detail: null,
          explained_by: {
            input_id: inputOf(cause?.id ?? `${screen.id}x001`),
            session_id: cause?.session_id ?? null,
            step_id: cause?.id ?? null,
            acted_at: later(previous, 600_000),
            summary: 'Delete on the first row removed it',
          },
          confidence: { score: 0.9, reason_code: 'cause_match' },
        },
        {
          kind: 'new',
          element_id: null,
          label: 'Banner',
          last_rect: null,
          this_rect: { left: 40, top: 40, width: 600, height: 36 },
          detail: null,
          explained_by: null,
          confidence: { score: 0.3, reason_code: 'no_cause' },
        },
      ],
    },
  };
}

/**
 * The engine's views beyond the map, as an engine that offers them answers: listSessionEffects and the screen element
 * and revisit reads. `steps` are the steps visible now on the replay clock, so an act's effect shows once its step does;
 * an act that raised one of the sample leads lists it.
 */
export function fixtureEngineViews(data: () => EngineViewsData, steps: () => Step[], now: () => number): FixtureHandlers {
  const d = {
    projectId: () => data().project.id,
    steps,
    sessionExists: (id: string) => data().sessions.some((s) => s.id === id),
    screens: () => data().screens,
  };
  const leads = new Map<string, string[]>();
  const sample = sampleLeads(now());
  for (const l of sample) leads.set(l.lead.trigger.input_id, [...(leads.get(l.lead.trigger.input_id) ?? []), l.lead_id]);
  const screen = (id: string | undefined) => d.screens().find((s) => s.id === id) ?? notFound('screen');
  const effects = (sessionId: string) => {
    const steps = d.steps().filter((s) => s.session_id === sessionId);
    return steps
      .map((s) => effectOf(s, steps, leads))
      .filter((e): e is ActEffect => e !== null)
      .sort((a, b) => a.seq - b.seq);
  };
  const usesOf = (screenId: string) =>
    d
      .steps()
      .filter((s) => s.screen_at_capture.screen_id === screenId)
      .flatMap((s) => {
        const effect = effectOf(s, d.steps());
        return effect ? [{ effect, sessionId: s.session_id }] : [];
      });
  const causeOn = (screenId: string | undefined) => d.steps().find((s) => s.tool === 'act' && s.screen_at_capture.screen_id === screenId);
  // The first sample lead stands for a use of each screen's Delete icon that broke its pattern.
  const first = sample[0];
  const deviation: ElementDeviation | null = first
    ? { lead_id: first.lead_id, input_id: first.lead.trigger.input_id, summary: first.lead.observed.text, raised_at: first.received_at }
    : null;
  return {
    listSessionEffects: (a) => {
      const id = a.params?.session_id ?? '';
      if (!d.sessionExists(id)) notFound('session');
      return { available: true, unavailable: null, items: effects(id) };
    },
    listScreenElements: (a) => ({ available: true, unavailable: null, items: elementsOf(screen(a.params?.screen_id)) }),
    getElement: (a) => {
      for (const s of d.screens()) {
        const el = elementsOf(s).find((e) => e.element_id === a.params?.element_id);
        const others = d.screens().filter((o) => o.id !== s.id && !o.identity_key.overlay);
        if (el) return elementDetail(s, el, { projectId: d.projectId(), uses: usesOf(s.id), others, deviation });
      }
      return notFound('element');
    },
    listScreenRevisits: (a) => {
      const r = revisitOf(screen(a.params?.screen_id), causeOn(a.params?.screen_id));
      return { available: true, unavailable: null, items: r ? [r.summary] : [] };
    },
    getScreenRevisit: (a) => {
      const r = revisitOf(screen(a.params?.screen_id), causeOn(a.params?.screen_id));
      return r && r.revisit.id === a.params?.revisit_id ? r.revisit : notFound('revisit');
    },
  };
}
