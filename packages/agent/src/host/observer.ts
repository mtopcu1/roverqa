// The observer: describe and identify screenshots (SPEC §6.3), applying the vision cost rules, and remember where the
// agent is. It owns the last observation, the screen a route check confirmed, the map's screen names and describe
// vocabulary, and the recently described screenshots that describe reuse draws on.
import {
  type McpToolOutput,
  type ScreenDescription,
  type ScreenObservation,
  type Step,
  screenName,
  type VisionCostPolicy,
} from '@roverqa/shared';
import { RecentShots } from '../explore/reuse.js';
import type { MappedSubSteps } from '../hands/dump.js';
import { SAME_SCREEN_PHASH_DISTANCE } from '../hands/screen.js';
import { hammingDistance, imageRefFor, perceptualHash } from '../image/png.js';
import { maskDescription, type NamedValue } from '../masking/credentials.js';
import { newId, nowIso } from '../util/ids.js';
import { pickGreyZone } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import { canonicalText, type DescribeVocabulary, describeScreen, identityKey, projectKeyContext } from '../vision/describe.js';
import type { ControlLink } from './link.js';
import type { Shot, StepDraft, StepRecorder } from './steps.js';

type Location = McpToolOutput<'look'>['location'];
type AtCapture = Step['screen_at_capture'];
type Identified = { location: Location; atCapture: AtCapture };

/** The last described screen: what it showed and where it is on the map. */
export interface LastObservation {
  id: string;
  phash: string;
  description: ScreenDescription;
  location: Location;
  atCapture: AtCapture;
}

/** The description of a screen nobody described (no observation yet). */
export function emptyDescription(): ScreenDescription {
  return {
    app_area: 'unknown',
    screen_kind: 'other',
    title: null,
    nav_selected: null,
    overlay: null,
    regions: [],
    primary_controls: [],
    anomalies: [],
    scrollable: { vertical: false, horizontal: false },
    more_content: { below: false, right: false },
    elements: [],
    counters: [],
    occlusions: [],
  };
}

/** One observed screenshot. `unchanged`: the description was reused from the last screen. */
export interface ObserveResult {
  observation: ScreenObservation;
  location: Location;
  atCapture: AtCapture;
  unchanged: boolean;
  describeMs: number | null;
  identifyMs: number | null;
}

/** A screen confirmed without a description (a route stop's yes/no check). */
export interface ConfirmedScreen {
  id: string;
  name: string;
}

export interface ObserverContext {
  projectId: string;
  /** The project's name: the app's own name never names a screen (the map's key context, `projectKeyContext`). */
  projectName: string;
  sessionId: string;
  jobId: string;
  buildId: string | null;
  credentials: readonly NamedValue[];
  /** The job's app areas, merged with control's live vocabulary. */
  vocabulary: readonly string[];
  cost: VisionCostPolicy;
}

/** What the observer needs from the session host. */
export interface ObserverDeps {
  ctx: ObserverContext;
  vision: VisionCaller;
  link: Pick<ControlLink, 'rpc' | 'sendDurable' | 'putBlob'>;
  /** Where the observer records its vision usage and counters: on the step in progress. */
  steps: Pick<StepRecorder, 'usage' | 'count'>;
  /** Log a failed control call; `offline` when control is unreachable. */
  controlFailed(method: string, e: unknown): 'offline' | 'error';
}

type ObservationBase = Omit<ScreenObservation, 'description_from' | 'description' | 'identity_key' | 'canonical_text'>;

export class Observer {
  private lastObs: LastObservation | null = null;
  /** Screen confirmed by a cheap route check (no description yet). */
  private confirmed: ConfirmedScreen | null = null;
  private readonly names = new Map<string, string>();
  private vocab: DescribeVocabulary | null = null;
  /** Recently described screenshots for describe reuse (vision_cost.identical_match: pixels). */
  private readonly recentShots: RecentShots<LastObservation>;

  constructor(private readonly d: ObserverDeps) {
    this.recentShots = new RecentShots(d.ctx.cost.reuse_recent_descriptions ?? 4);
  }

  /** The last described screen (null after a route check confirmed one without a description). */
  get last(): LastObservation | null {
    return this.lastObs;
  }

  /** The current screen's map id: the described one, else the one a route check confirmed. */
  get screenId(): string | null {
    return this.lastObs?.location.screen_id ?? this.confirmed?.id ?? null;
  }

  /** The current screen's name: the described one, else the one a route check confirmed. */
  get screenName(): string | null {
    return this.lastObs?.location.name ?? this.confirmed?.name ?? null;
  }

  /** A route check confirmed this screen: the next observe must describe it again, with no reuse of the old one. */
  confirm(screen: ConfirmedScreen): void {
    this.lastObs = null;
    this.confirmed = screen;
  }

  /** The map grows during the run: fetch its vocabulary again at the next describe. */
  refreshVocabulary(): void {
    this.vocab = null;
  }

  /** The name of a map screen seen in this session (its id when unknown). */
  nameOf(id: string): string {
    return this.names.get(id) ?? id;
  }

  /**
   * Describe + identify one screenshot, applying the vision cost rules: a near-identical screenshot reuses the
   * previous description and location without any vision call (rule 1).
   */
  async observe(
    draft: StepDraft,
    shot: Shot,
    source: ScreenObservation['source'],
    substepIndex: number | null,
    scroll: ScreenObservation['scroll'] = { vertical: null, horizontal: null },
    predictedScreenId: string | null = null,
  ): Promise<ObserveResult> {
    const phash = perceptualHash(shot.png);
    const base: ObservationBase = {
      id: newId('observation'),
      project_id: this.d.ctx.projectId,
      session_id: this.d.ctx.sessionId,
      step_id: draft.id,
      source,
      substep_index: substepIndex,
      captured_at: nowIso(),
      image: shot.ref,
      phash,
      embedding: null,
      scroll,
      build_id: this.d.ctx.buildId,
    };
    const prev = this.lastObs;
    const cost = this.d.ctx.cost;
    // Describe reuse. `pixels` (default): the screenshot equals (up to identical_max_changed_pixels) the last one or
    // one of the last few described ones. `phash`: the older coarse dHash match against the last one only.
    if (cost.skip_identical && cost.identical_match === 'phash') {
      if (prev && hammingDistance(prev.phash, phash) <= cost.identical_phash_distance) return this.reuseLast(draft, base, prev);
    } else if (cost.skip_identical) {
      const hit = this.recentShots.find(shot.png, cost.identical_max_changed_pixels);
      if (hit && hit.age === 0 && prev && prev.description === hit.value.description) return this.reuseLast(draft, base, prev);
      if (hit) return this.reuseOlder(draft, base, hit.value, shot.png, predictedScreenId);
    }
    return this.describeNew(draft, base, shot.png, predictedScreenId);
  }

  /** The same screen as the last one: no vision call, no identify. */
  private reuseLast(draft: StepDraft, base: ObservationBase, prev: LastObservation): ObserveResult {
    this.d.steps.count('describe_reused');
    const observation = this.send(draft, base, prev.description, prev.id);
    const atCapture: AtCapture = { ...prev.atCapture, is_new: false, method: 'identical_skip' };
    const location = { ...prev.location, status: prev.location.status === 'new' ? ('known' as const) : prev.location.status };
    this.lastObs = { ...prev, id: base.id, phash: base.phash };
    return { observation, location, atCapture, unchanged: true, describeMs: null, identifyMs: null };
  }

  /**
   * Seen moments ago (e.g. back on a list after a detail): reuse the description, but identify again so the map
   * records the visit and the transition as usual.
   */
  private async reuseOlder(
    draft: StepDraft,
    base: ObservationBase,
    reused: LastObservation,
    png: Buffer,
    predictedScreenId: string | null,
  ): Promise<ObserveResult> {
    this.d.steps.count('describe_reused');
    const observation = this.send(draft, base, reused.description, reused.id);
    const t0 = Date.now();
    const { location, atCapture } = await this.identify(draft, observation, png, predictedScreenId);
    const identifyMs = Date.now() - t0;
    this.land({ id: base.id, phash: base.phash, description: reused.description, location, atCapture });
    this.recentShots.touch(reused, (v) => ({ ...v, location, atCapture }));
    return { observation, location, atCapture, unchanged: false, describeMs: null, identifyMs };
  }

  /** A screenshot not seen recently: describe it, then identify it. */
  private async describeNew(
    draft: StepDraft,
    base: ObservationBase,
    png: Buffer,
    predictedScreenId: string | null,
  ): Promise<ObserveResult> {
    const cost = this.d.ctx.cost;
    const d = await describeScreen(this.d.vision, png, {
      temperature: cost.describe_temperature,
      vocabulary: await this.vocabulary(),
      visualChecks: cost.ask_clipping_contrast,
    });
    this.d.steps.count('describe_calls');
    this.d.steps.usage(draft, 'describe', d.usage, d.ms);
    if (d.visual.clipping) this.d.steps.count('describe_clipping');
    if (d.visual.low_contrast) this.d.steps.count('describe_low_contrast');
    // The app can show a credential back (a search that repeats the query, a profile with a key): mask it before
    // the description goes anywhere (observation, canonical text, the map, the brain).
    const description = maskDescription(d.description, this.d.ctx.credentials);
    const observation = this.send(draft, base, description, null);
    const t0 = Date.now();
    const { location, atCapture } = await this.identify(draft, observation, png, predictedScreenId);
    const identifyMs = Date.now() - t0;
    const seen: LastObservation = { id: base.id, phash: base.phash, description, location, atCapture };
    this.land(seen);
    if (cost.skip_identical && cost.identical_match === 'pixels') this.recentShots.add(png, seen);
    return { observation, location, atCapture, unchanged: false, describeMs: d.ms, identifyMs };
  }

  /** Observations are sent before the step (and before identify) so control can always resolve references. */
  private send(draft: StepDraft, base: ObservationBase, description: ScreenDescription, from: string | null): ScreenObservation {
    const key = identityKey(description, projectKeyContext(this.d.ctx.projectName));
    const observation: ScreenObservation = {
      ...base,
      description_from: from,
      description,
      identity_key: key,
      canonical_text: canonicalText(description, key),
    };
    this.d.link.sendDurable('observation', { observation });
    draft.observationIds.push(base.id);
    return observation;
  }

  private land(seen: LastObservation): void {
    this.lastObs = seen;
    const l = seen.location;
    this.confirmed = l.screen_id ? { id: l.screen_id, name: l.name ?? l.screen_id } : null;
  }

  /** Identify navigating plan screenshots (SPEC §20) and attach them to their sub-steps. */
  async planShots(
    draft: StepDraft,
    mapped: MappedSubSteps,
    refHash: string,
    offset: number,
  ): Promise<{ passed: Location[]; refHash: string }> {
    const passed: Location[] = [];
    const plan = [...mapped.planShots.entries()].sort(([a], [b]) => a - b);
    for (const [idx, png] of plan) {
      const ref = imageRefFor(png, { masked: !!mapped.maskedShots?.has(idx) });
      this.d.link.putBlob(ref.sha256, png, ref.mime);
      const sub = mapped.substeps[idx];
      if (sub) sub.screenshot = ref;
      const h = perceptualHash(png);
      // A plan screenshot that isn't the same screen as the last identified one is navigation.
      if (hammingDistance(h, refHash) > SAME_SCREEN_PHASH_DISTANCE) {
        const o = await this.observe(draft, { png, ref }, 'plan_screenshot', idx + offset);
        if (sub) sub.observation_id = o.observation.id;
        if (!o.unchanged) passed.push(o.location);
        refHash = h;
      }
    }
    return { passed, refHash };
  }

  /** Map vocabulary for the describe prompt: the job's areas plus control's live areas/overlays (fetched once). */
  private async vocabulary(): Promise<DescribeVocabulary> {
    if (this.vocab) return this.vocab;
    const v = await this.d.link.rpc('memory.vocabulary', { job_id: this.d.ctx.jobId }).catch((e: unknown) => {
      this.d.controlFailed('memory.vocabulary', e);
      return null;
    });
    const vocab = {
      areas: [...new Set([...this.d.ctx.vocabulary, ...(v?.areas ?? [])])],
      overlays: v?.overlays ?? [],
    };
    // A failed fetch is asked again at the next describe, not replaced by the job's list for the rest of the session.
    if (v) this.vocab = vocab;
    return vocab;
  }

  /** The screen's name while control can't name it: the map's own rule (`screenName` of the identity key). */
  private nameOffline(d: ScreenDescription): string {
    return screenName(identityKey(d, projectKeyContext(this.d.ctx.projectName)));
  }

  private async identify(
    draft: StepDraft,
    observation: ScreenObservation,
    png: Buffer,
    predictedScreenId: string | null,
  ): Promise<Identified> {
    let res: Awaited<ReturnType<typeof this.d.link.rpc<'screen.identify'>>>;
    try {
      res = await this.d.link.rpc('screen.identify', { observation, predicted_screen_id: predictedScreenId });
    } catch (e) {
      // Identification is deferred, control matches on upload (decision P6). Unreachable is `offline`; an error answer
      // is `control_error` (logged).
      const method = this.d.controlFailed('screen.identify', e) === 'offline' ? 'offline' : 'control_error';
      return {
        location: { screen_id: null, name: this.nameOffline(observation.description), status: 'unknown', visits: 0, expected_screen: null },
        atCapture: { screen_id: null, name: null, is_new: false, method, similarity: null },
      };
    }
    const expected = res.unexpected && predictedScreenId ? { screen_id: predictedScreenId, name: this.nameOf(predictedScreenId) } : null;
    if (res.outcome === 'grey_zone' && res.candidates.length > 0) {
      const resolved = await this.resolveGreyZone(draft, observation, png, res.candidates, res.similarity, expected);
      if (resolved) return resolved;
    }
    if (!res.screen) {
      return {
        location: {
          screen_id: null,
          name: this.nameOffline(observation.description),
          status: 'uncertain',
          visits: 0,
          expected_screen: expected,
        },
        atCapture: { screen_id: null, name: null, is_new: false, method: 'grey_zone', similarity: res.similarity },
      };
    }
    this.names.set(res.screen.screen_id, res.screen.name);
    const isNew = res.outcome === 'new';
    const method: AtCapture['method'] = isNew
      ? 'new'
      : predictedScreenId && predictedScreenId === res.screen.screen_id
        ? 'route_prediction'
        : res.similarity === null || res.similarity >= 0.9999
          ? 'exact_key'
          : 'embedding';
    return {
      location: {
        screen_id: res.screen.screen_id,
        name: res.screen.name,
        status: isNew ? 'new' : 'known',
        visits: res.screen.visits,
        expected_screen: expected,
      },
      atCapture: { screen_id: res.screen.screen_id, name: res.screen.name, is_new: isNew, method, similarity: res.similarity },
    };
  }

  /** Grey zone: one vision pick among control's candidates. Null when control can't record it (left unresolved). */
  private async resolveGreyZone(
    draft: StepDraft,
    observation: ScreenObservation,
    png: Buffer,
    candidates: Parameters<typeof pickGreyZone>[2],
    similarity: number | null,
    expected: Location['expected_screen'],
  ): Promise<Identified | null> {
    const pick = await pickGreyZone(this.d.vision, png, candidates);
    this.d.steps.usage(draft, 'grey_zone', pick.usage, pick.ms);
    try {
      const resolved = await this.d.link.rpc('screen.resolve_grey_zone', { observation_id: observation.id, choice_screen_id: pick.choice });
      this.names.set(resolved.screen_id, resolved.name);
      return {
        location: {
          screen_id: resolved.screen_id,
          name: resolved.name,
          status: resolved.is_new ? 'new' : 'uncertain',
          visits: 0,
          expected_screen: expected,
        },
        atCapture: { screen_id: resolved.screen_id, name: resolved.name, is_new: resolved.is_new, method: 'grey_zone', similarity },
      };
    } catch (e) {
      this.d.controlFailed('screen.resolve_grey_zone', e);
      return null;
    }
  }
}
