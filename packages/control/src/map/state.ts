// Pure screen-identity state machine. Both the incremental path and the full rebuild feed observations through
// `decide` + `applyDecision` in arrival order and corrections through `applyCorrection`, so they end up identical.
//
// Matching order (decision M2, identity v3): route prediction → exact identity key → same layout (layout key or
// screenshot) → text embedding against each screen's canonical observations (never single-link over all members)
// → grey zone (vision picks a candidate or "none").
//
// Identity v3 (fewer duplicate screens):
// - Areas and overlays are compared in their normalised form (`areaBucket`, `overlaysMatch`): "Task" = "Tasks",
//   "Login" = "Sign In", "profile menu" = "menu". The area is a hint, not a hard filter: a screen in another area
//   still matches on the same layout plus a close text (`cross_area_penalty` is taken off its text similarity).
// - The screenshot's layout (`visual.ts`) is the second signal: the same page with other data (another task, another
//   project's board) keeps its layout while its description, and so its embedding, changes.
// - An overlay belongs to its parent page: overlay screens match on the parent's area plus the overlay name, never on
//   the describer's kind for the page beneath ("dialog" vs "form" vs "list").
import type { EmbedderConfig, IdentityKey, MapCorrection, ScreenMember } from '@roverqa/shared';
import { cosine } from '../embedder/index.js';
import { areaBucket, overlaysMatch } from '../memory/identity.js';
import { hashId } from '../util/ids.js';
import { visualSimilarity } from './visual.js';

export const MATCHER_VERSION = 'm3-identity-v3+route+key+layout+visual+e5-canonical';

export type MatchConfig = Pick<EmbedderConfig, 'match_threshold' | 'grey_zone_floor' | 'grey_zone_candidates'> &
  Partial<Pick<EmbedderConfig, 'visual_match_threshold' | 'visual_doubt_floor' | 'cross_area_penalty'>>;

/** Defaults for the v3 settings when a config predates them (calibrated on the identity harness, see docs). */
export const V3_DEFAULTS = { visual_match_threshold: 0.7, visual_doubt_floor: 0.5, cross_area_penalty: 0.005 } as const;

export interface ObsInput {
  id: string;
  project_id: string;
  key: IdentityKey;
  vec: Float32Array;
  /** Structure without title or content (`deriveLayoutKey`); null = too thin to vouch for identity. */
  layout?: string | null;
  /** Screenshot layout signature (`visualSignature`); null when the image is missing or not decodable. */
  visual?: Uint8Array | null;
}

export interface Hint {
  predicted_anchor_observation_id: string | null;
  grey_choice: 'candidate' | 'none' | null;
  grey_choice_anchor_observation_id: string | null;
}

export interface ScreenState {
  id: string;
  key: IdentityKey;
  name: string;
  name_source: 'auto' | 'user' | 'seed';
  /** Primary canonical first; merged screens add theirs. */
  canonicals: string[];
}

export interface PairState {
  observation_id: string;
  candidate_anchor_observation_id: string;
  similarity: number;
  grey_zone_choice: 'candidate' | 'none' | 'not_run';
  /** Screenshot layout similarity to the candidate when both have one. */
  visual?: number | null;
}

export interface MemberState {
  screen_id: string;
  method: ScreenMember['method'];
  similarity: number | null;
}

export interface Candidate {
  screen_id: string;
  similarity: number;
  /** Layout similarity of the screenshots (best canonical), null when either has no signature. */
  visual?: number | null;
}

export interface Decision {
  /** null = create a new screen with this observation as canonical. */
  screen_id: string | null;
  method: ScreenMember['method'];
  similarity: number | null;
  outcome: 'matched' | 'new' | 'grey_zone';
  /** Grey zone: candidates for the vision check, best first. */
  candidates: Candidate[];
  /** Grey zone still waiting for the agent's vision check (assigned provisionally to the best candidate). */
  pending: boolean;
  predicted_screen_id: string | null;
  unexpected: boolean;
}

interface Scored extends Candidate {
  sc: ScreenState;
  area: boolean;
  overlay: boolean;
  /** Same full key (normalised area and overlay, same kind for pages) as one of the screen's canonicals. */
  full: boolean;
}

/** Text similarity after the cross-area penalty. */
function effectiveSimilarity(c: Scored, crossPenalty: number): number {
  return c.similarity - (c.area ? 0 : crossPenalty);
}

/**
 * Grey zone: same full key, text between the floor and the match threshold. Clearly different layouts are not a
 * doubt (a new screen): a screenshot below `visual_doubt_floor` rules the screen out.
 */
function greyZone(scored: Scored[], cfg: MatchConfig): Candidate[] {
  const doubtFloor = cfg.visual_doubt_floor ?? V3_DEFAULTS.visual_doubt_floor;
  return scored
    .filter((c) => c.full && c.similarity >= cfg.grey_zone_floor && (c.visual == null || c.visual >= doubtFloor))
    .slice(0, cfg.grey_zone_candidates)
    .map((c) => ({ screen_id: c.screen_id, similarity: c.similarity, visual: c.visual ?? null }));
}

export class MatchState {
  readonly screens = new Map<string, ScreenState>();
  readonly members = new Map<string, MemberState>();
  readonly pairs = new Map<string, PairState>();
  /** Vectors of every canonical observation (and in a rebuild, every observation). */
  readonly vecs = new Map<string, Float32Array>();
  readonly keys = new Map<string, IdentityKey>();
  /** Layout keys of canonical observations (and in a rebuild, of every observation). */
  readonly layouts = new Map<string, string>();
  /** Screenshot layout signatures of canonical observations (and in a rebuild, of every observation). */
  readonly visuals = new Map<string, Uint8Array>();

  constructor(readonly projectId: string) {}

  screenOf(observationId: string): ScreenState | undefined {
    const m = this.members.get(observationId);
    return m ? this.screens.get(m.screen_id) : undefined;
  }

  /** Best cosine of a vector against a screen's canonicals. */
  similarity(screen: ScreenState, vec: Float32Array): number {
    let best = -1;
    for (const c of screen.canonicals) {
      const v = this.vecs.get(c);
      if (v) best = Math.max(best, cosine(v, vec));
    }
    return best;
  }

  /** Best layout similarity of a screenshot signature against a screen's canonicals; null when none can compare. */
  visualSimilarity(screen: ScreenState, sig: Uint8Array | null | undefined): number | null {
    if (!sig) return null;
    let best: number | null = null;
    for (const c of screen.canonicals) {
      const v = this.visuals.get(c);
      if (v) best = Math.max(best ?? -1, visualSimilarity(v, sig));
    }
    return best;
  }

  private keyOfCanonical(screen: ScreenState, c: string): IdentityKey {
    return this.keys.get(c) ?? screen.key;
  }

  /** Same area (normalised) as any of the screen's canonicals (merged screens span several). */
  sameArea(screen: ScreenState, key: IdentityKey): boolean {
    const b = areaBucket(key.area);
    return screen.canonicals.some((c) => areaBucket(this.keyOfCanonical(screen, c).area) === b);
  }

  /** Same overlay (normalised; both none counts) as any of the screen's canonicals. */
  sameOverlay(screen: ScreenState, key: IdentityKey): boolean {
    return screen.canonicals.some((c) => overlaysMatch(this.keyOfCanonical(screen, c).overlay, key.overlay));
  }

  /** Overlay open on both or on neither: a page and the same page with a menu open are never one screen. */
  sameOverlayPresence(screen: ScreenState, key: IdentityKey): boolean {
    return screen.canonicals.some((c) => (this.keyOfCanonical(screen, c).overlay == null) === (key.overlay == null));
  }

  /** Same area and overlay (normalised) as any of the screen's canonicals. */
  inBucket(screen: ScreenState, key: IdentityKey): boolean {
    return this.sameArea(screen, key) && this.sameOverlay(screen, key);
  }

  /** Same full key (normalised area and overlay, same kind) as any canonical; overlays ignore the kind beneath. */
  sameFullKey(screen: ScreenState, key: IdentityKey): boolean {
    return screen.canonicals.some((c) => {
      const k = this.keyOfCanonical(screen, c);
      return sameKey(k, key);
    });
  }

  /** Any canonical of the screen has this kind. */
  sameKindAs(screen: ScreenState, key: IdentityKey): boolean {
    return screen.canonicals.some((c) => this.keyOfCanonical(screen, c).kind === key.kind);
  }

  /** Best-scored same-key screen with a canonical of this layout. */
  layoutMatch(key: IdentityKey, layout: string, scored: Candidate[]): Candidate | undefined {
    return scored.find((c) => {
      const sc = this.screens.get(c.screen_id)!;
      return this.sameFullKey(sc, key) && sc.canonicals.some((o) => this.layouts.get(o) === layout);
    });
  }

  decide(obs: ObsInput, hint: Hint | null, cfg: MatchConfig): Decision {
    const visualMatch = cfg.visual_match_threshold ?? V3_DEFAULTS.visual_match_threshold;
    const doubtFloor = cfg.visual_doubt_floor ?? V3_DEFAULTS.visual_doubt_floor;
    const crossPenalty = cfg.cross_area_penalty ?? V3_DEFAULTS.cross_area_penalty;
    const base = { candidates: [] as Candidate[], pending: false, unexpected: false };
    const predicted = hint?.predicted_anchor_observation_id ? this.screenOf(hint.predicted_anchor_observation_id) : undefined;
    const predicted_screen_id = predicted?.id ?? null;
    const finish = (d: Omit<Decision, 'predicted_screen_id' | 'unexpected'>): Decision => ({
      ...d,
      predicted_screen_id,
      unexpected: predicted !== undefined && d.screen_id !== predicted.id,
    });

    // 1. Route prediction: the known edge (or a scroll on the same screen) says where we should be; accept when the
    // description fits. Same area and overlay is enough: the describer wavers on the kind (list vs dashboard), most
    // often after a scroll (spec §22).
    if (predicted && this.inBucket(predicted, obs.key)) {
      const s = this.similarity(predicted, obs.vec);
      if (s >= cfg.grey_zone_floor)
        return finish({ ...base, screen_id: predicted.id, method: 'route_prediction', similarity: s, outcome: 'matched' });
    }

    const scored = this.score(obs, crossPenalty);
    const effective = (c: Scored) => effectiveSimilarity(c, crossPenalty);
    const matched = (c: Scored, method: Decision['method']) =>
      finish({ ...base, screen_id: c.screen_id, method, similarity: c.similarity, outcome: 'matched' });

    // 2. Exact identity key (normalised; an overlay ignores the kind of the page beneath).
    const sameKeyBest = scored.find((c) => c.full);
    if (sameKeyBest && sameKeyBest.similarity >= cfg.match_threshold) return matched(sameKeyBest, 'exact_key');
    // 2a. An overlay is its name over its parent page: same area and overlay name, and the page beneath alike (the
    // layout at the match threshold, or the same kind without screenshots). The text is mostly the record's title.
    // A modal's own edges make any two pages beneath it look closer, hence the match threshold, not the doubt floor.
    if (obs.key.overlay != null) {
      const ov = scored
        .filter(
          (c) =>
            c.full && (c.visual != null ? c.visual >= visualMatch : this.sameKindAs(c.sc, obs.key) && c.similarity >= cfg.grey_zone_floor),
        )
        .sort((a, b) => (b.visual ?? 0) - (a.visual ?? 0) || b.similarity - a.similarity)[0];
      if (ov) return matched(ov, 'exact_key');
    }
    // 2b. Same layout as a canonical of a same-key screen: the same page with other data (a board filtered to another
    // project, a list with a query). Its title or content pulled the embedding down; it is a variant, not a screen.
    if (obs.layout) {
      const byLayout = this.layoutMatch(obs.key, obs.layout, scored);
      if (byLayout) return matched(byLayout as Scored, 'exact_key');
    }
    // 2c. Same screenshot layout in the same area (any kind: the describer wavers between list and dashboard). The
    // text says little here: a record's title and content move the embedding more than the page does. Another area
    // needs the text too: at least the grey-zone floor after the cross-area penalty.
    // Another kind (an empty state vs an error page, both mostly blank) needs a closer layout: halfway to identical.
    const byVisual = [...scored]
      .filter(
        (c) =>
          c.visual != null &&
          c.visual >= (c.full || obs.key.overlay != null ? visualMatch : (1 + visualMatch) / 2) &&
          (c.area || effective(c) >= cfg.grey_zone_floor),
      )
      .sort((a, b) => (b.full ? 1 : 0) - (a.full ? 1 : 0) || b.visual! - a.visual! || b.similarity - a.similarity)[0];
    if (byVisual) return matched(byVisual, 'embedding');
    // 3. Embedding within the area when the kind differs, unless the screenshots say another page.
    const best = scored.find((c) => c.area && c.overlay && (c.visual == null || c.full || c.visual >= doubtFloor));
    if (best && best.similarity >= cfg.match_threshold) return matched(best, 'embedding');

    // 4. Grey zone (`greyZone`): the rest go to the agent's vision check.
    const candidates = greyZone(scored, cfg);
    if (candidates.length > 0) {
      const top = candidates[0]!;
      const cands = candidates;
      if (hint?.grey_choice === 'none')
        return finish({ ...base, candidates: cands, screen_id: null, method: 'new', similarity: null, outcome: 'new' });
      if (hint?.grey_choice === 'candidate' && hint.grey_choice_anchor_observation_id) {
        const chosen = this.screenOf(hint.grey_choice_anchor_observation_id);
        if (chosen) {
          return finish({
            ...base,
            candidates: cands,
            screen_id: chosen.id,
            method: 'grey_zone',
            similarity: this.similarity(chosen, obs.vec),
            outcome: 'matched',
          });
        }
      }
      return finish({
        ...base,
        candidates: cands,
        pending: true,
        screen_id: top.screen_id,
        method: 'grey_zone',
        similarity: top.similarity,
        outcome: 'grey_zone',
      });
    }
    return finish({ ...base, screen_id: null, method: 'new', similarity: null, outcome: 'new' });
  }

  /**
   * The grey-zone candidates of an observation against the current screens, best first: what `decide` weighs in its
   * last step. The identify answer asks the agent about exactly these (one rule, so the two never drift apart).
   */
  greyZoneCandidates(obs: Pick<ObsInput, 'key' | 'vec' | 'visual'>, cfg: MatchConfig): Candidate[] {
    return greyZone(this.score(obs, cfg.cross_area_penalty ?? V3_DEFAULTS.cross_area_penalty), cfg);
  }

  /**
   * Every screen with an overlay open iff this observation has one, scored and sorted best first. The area is a hint:
   * another area costs `cross_area_penalty` of text similarity (and, in `decide`, needs the same layout).
   */
  private score(obs: Pick<ObsInput, 'key' | 'vec' | 'visual'>, crossPenalty: number): Scored[] {
    const scored: Scored[] = [];
    for (const sc of this.screens.values()) {
      if (!this.sameOverlayPresence(sc, obs.key)) continue;
      const overlay = this.sameOverlay(sc, obs.key);
      // An overlay is its name: another dialog over the same page looks the same in the screenshot.
      if (obs.key.overlay != null && !overlay) continue;
      const area = this.sameArea(sc, obs.key);
      scored.push({
        screen_id: sc.id,
        similarity: this.similarity(sc, obs.vec),
        visual: this.visualSimilarity(sc, obs.visual),
        sc,
        area,
        overlay,
        full: area && overlay && (obs.key.overlay != null || this.sameFullKey(sc, obs.key)),
      });
    }
    const effective = (c: Scored) => effectiveSimilarity(c, crossPenalty);
    return scored.sort((a, b) => effective(b) - effective(a) || (a.screen_id < b.screen_id ? -1 : 1));
  }

  /**
   * Two existing screens are one page by the v3 rules, compared canonical to canonical (the one-time cleanup of maps
   * built by an older matcher, `MapEngine.mergeIdentityDuplicates`): an overlay open on both or neither; overlays
   * with the same name in the same area; pages in the same area with the same layout (a closer one across kinds),
   * or the same layout key; another area also needs the text at the grey-zone floor after the cross-area penalty.
   */
  samePage(a: ScreenState, b: ScreenState, cfg: MatchConfig): boolean {
    const visualMatch = cfg.visual_match_threshold ?? V3_DEFAULTS.visual_match_threshold;
    const crossPenalty = cfg.cross_area_penalty ?? V3_DEFAULTS.cross_area_penalty;
    for (const ca of a.canonicals) {
      const ka = this.keyOfCanonical(a, ca);
      for (const cb of b.canonicals) {
        const kb = this.keyOfCanonical(b, cb);
        if ((ka.overlay == null) !== (kb.overlay == null)) continue;
        const area = areaBucket(ka.area) === areaBucket(kb.area);
        if (ka.overlay != null) {
          if (!area || !overlaysMatch(ka.overlay, kb.overlay)) continue;
          const va = this.visuals.get(ca);
          const vb = this.visuals.get(cb);
          if (va && vb ? visualSimilarity(va, vb) >= visualMatch : ka.kind === kb.kind) return true;
          continue;
        }
        const la = this.layouts.get(ca);
        if (la && la === this.layouts.get(cb) && sameKey(ka, kb)) return true;
        const va = this.visuals.get(ca);
        const vb = this.visuals.get(cb);
        if (!va || !vb) continue;
        const vis = visualSimilarity(va, vb);
        if (vis < (ka.kind === kb.kind ? visualMatch : (1 + visualMatch) / 2)) continue;
        if (area) return true;
        const ta = this.vecs.get(ca);
        const tb = this.vecs.get(cb);
        if (ta && tb && cosine(ta, tb) - crossPenalty >= cfg.grey_zone_floor) return true;
      }
    }
    return false;
  }

  /** Apply a decision; returns the screen id and whether it was created. */
  applyDecision(obs: ObsInput, d: Decision, hint: Hint | null): { screen_id: string; created: boolean } {
    this.vecs.set(obs.id, obs.vec);
    this.keys.set(obs.id, obs.key);
    if (obs.layout) this.layouts.set(obs.id, obs.layout);
    if (obs.visual) this.visuals.set(obs.id, obs.visual);
    let screenId = d.screen_id;
    let created = false;
    if (screenId === null) {
      screenId = this.createScreen(obs.id, obs.key);
      created = true;
    }
    this.members.set(obs.id, { screen_id: screenId, method: d.method, similarity: d.similarity });
    if (d.candidates.length > 0) {
      const chosenCandidate = d.method === 'grey_zone' && !d.pending ? d.candidates.find((c) => c.screen_id === screenId) : undefined;
      const cand = chosenCandidate ?? d.candidates[0]!;
      this.pairs.set(obs.id, {
        observation_id: obs.id,
        candidate_anchor_observation_id: this.screens.get(cand.screen_id)!.canonicals[0]!,
        similarity: cand.similarity,
        grey_zone_choice: hint?.grey_choice ?? 'not_run',
        visual: cand.visual ?? null,
      });
    }
    return { screen_id: screenId, created };
  }

  createScreen(canonicalObsId: string, key: IdentityKey, name?: string, nameSource: ScreenState['name_source'] = 'auto'): string {
    const id = hashId('screen', this.projectId, canonicalObsId);
    const existing = this.screens.get(id);
    if (existing) return id;
    this.screens.set(id, {
      id,
      key,
      name: name ?? this.uniqueName(autoName(key)),
      name_source: name ? nameSource : 'auto',
      canonicals: [canonicalObsId],
    });
    return id;
  }

  uniqueName(base: string, except?: string): string {
    const taken = new Set([...this.screens.values()].filter((s) => s.id !== except).map((s) => s.name));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${base} (${n})`)) return `${base} (${n})`;
  }

  /** Apply a user correction. Returns false when its anchors no longer resolve (skipped). */
  applyCorrection(c: MapCorrection): boolean {
    const ch = c.change;
    if (ch.kind === 'rename') {
      const s = this.screenOf(ch.anchor_observation_id);
      if (!s) return false;
      s.name = ch.name;
      s.name_source = 'user';
      return true;
    }
    if (ch.kind === 'merge') {
      const targets = unique(ch.anchor_observation_ids.map((o) => this.screenOf(o)).filter((s): s is ScreenState => !!s));
      const survivor = targets[0];
      if (!survivor || targets.length < 2) {
        if (survivor && ch.name) Object.assign(survivor, { name: ch.name, name_source: 'user' });
        return !!survivor;
      }
      for (const victim of targets.slice(1)) {
        for (const [obsId, m] of this.members) {
          if (m.screen_id === victim.id) this.members.set(obsId, { screen_id: survivor.id, method: 'correction', similarity: null });
        }
        survivor.canonicals.push(...victim.canonicals);
        this.screens.delete(victim.id);
      }
      if (ch.name) {
        survivor.name = ch.name;
        survivor.name_source = 'user';
      }
      return true;
    }
    // split
    const first = ch.groups[0]?.[0];
    const source = first ? this.screenOf(first) : undefined;
    if (!source) return false;
    ch.groups.forEach((group, gi) => {
      const name = ch.names?.[gi] ?? null;
      if (gi === 0) {
        if (name) Object.assign(source, { name, name_source: 'user' });
        return;
      }
      const inSource = group.filter((o) => this.members.get(o)?.screen_id === source.id);
      const head = inSource[0];
      if (!head) return;
      const key = this.keys.get(head) ?? source.key;
      const newId = this.createScreen(head, key, name ?? undefined, 'user');
      const target = this.screens.get(newId)!;
      for (const o of inSource) {
        this.members.set(o, { screen_id: newId, method: 'correction', similarity: null });
        const ci = source.canonicals.indexOf(o);
        if (ci >= 0) {
          source.canonicals.splice(ci, 1);
          if (!target.canonicals.includes(o)) target.canonicals.push(o);
        }
      }
    });
    if (source.canonicals.length === 0) source.canonicals.push(first!);
    return true;
  }
}

/** Same normalised area and overlay; the kind must agree for pages, overlays ignore the kind beneath them. */
export function sameKey(a: IdentityKey, b: IdentityKey): boolean {
  if (areaBucket(a.area) !== areaBucket(b.area) || !overlaysMatch(a.overlay, b.overlay)) return false;
  return a.overlay != null || a.kind === b.kind;
}

const titleCase = (s: string) => s.replace(/(^|[\s-])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());

/** "Tasks › Detail", "Tasks › List › Delete task". */
export function autoName(key: IdentityKey): string {
  const parts = [titleCase(key.area.trim() || 'Unknown'), titleCase(key.kind.replace(/-/g, ' '))];
  if (key.overlay) parts.push(key.overlay);
  return parts.join(' › ');
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}
