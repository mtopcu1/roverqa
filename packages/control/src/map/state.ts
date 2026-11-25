// Pure screen-identity state machine. Both the incremental path and the full rebuild feed observations through
// `decide` + `applyDecision` in arrival order and corrections through `applyCorrection`, so they end up identical.
//
// Matching order (decision M2): route prediction → exact identity key → e5 cosine against each screen's canonical
// observations (never single-link over all members) → grey zone (vision picks a candidate or "none").
import type { EmbedderConfig, IdentityKey, MapCorrection, ScreenMember } from '@roverqa/shared';
import { cosine } from '../embedder/index.js';
import { hashId } from '../util/ids.js';

export const MATCHER_VERSION = 'm2-identity-v2+route-bucket+key+layout+e5-canonical';

export type MatchConfig = Pick<EmbedderConfig, 'match_threshold' | 'grey_zone_floor' | 'grey_zone_candidates'>;

export interface ObsInput {
  id: string;
  project_id: string;
  key: IdentityKey;
  vec: Float32Array;
  /** Structure without title or content (`deriveLayoutKey`); null = too thin to vouch for identity. */
  layout?: string | null;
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
}

export interface MemberState {
  screen_id: string;
  method: ScreenMember['method'];
  similarity: number | null;
}

export interface Candidate {
  screen_id: string;
  similarity: number;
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

export class MatchState {
  readonly screens = new Map<string, ScreenState>();
  readonly members = new Map<string, MemberState>();
  readonly pairs = new Map<string, PairState>();
  /** Vectors of every canonical observation (and in a rebuild, every observation). */
  readonly vecs = new Map<string, Float32Array>();
  readonly keys = new Map<string, IdentityKey>();
  /** Layout keys of canonical observations (and in a rebuild, of every observation). */
  readonly layouts = new Map<string, string>();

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

  /** Same area and overlay as any of the screen's canonicals (merged screens span several). */
  inBucket(screen: ScreenState, key: IdentityKey): boolean {
    return screen.canonicals.some((c) => {
      const k = this.keys.get(c) ?? screen.key;
      return norm(k.area) === norm(key.area) && norm(k.overlay) === norm(key.overlay);
    });
  }

  /** Best-scored same-key screen with a canonical of this layout. */
  layoutMatch(key: IdentityKey, layout: string, scored: Candidate[]): Candidate | undefined {
    return scored.find((c) => {
      const sc = this.screens.get(c.screen_id)!;
      return sameKey(sc.key, key) && sc.canonicals.some((o) => this.layouts.get(o) === layout);
    });
  }

  decide(obs: ObsInput, hint: Hint | null, cfg: MatchConfig): Decision {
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

    // Identity pre-filter (spike S0): only screens in the same area with the same overlay are candidates.
    const scored: Candidate[] = [];
    for (const sc of this.screens.values()) {
      if (this.inBucket(sc, obs.key)) scored.push({ screen_id: sc.id, similarity: this.similarity(sc, obs.vec) });
    }
    scored.sort((a, b) => b.similarity - a.similarity || (a.screen_id < b.screen_id ? -1 : 1));

    // 2. Exact identity key bucket.
    const sameKeyBest = scored.find((c) => sameKey(this.screens.get(c.screen_id)!.key, obs.key));
    if (sameKeyBest && sameKeyBest.similarity >= cfg.match_threshold) {
      return finish({
        ...base,
        screen_id: sameKeyBest.screen_id,
        method: 'exact_key',
        similarity: sameKeyBest.similarity,
        outcome: 'matched',
      });
    }
    // 2b. Same layout as a canonical of a same-key screen: the same page with other data (a board filtered to another
    // project, a list with a query). Its title or content pulled the embedding down; it is a variant, not a screen.
    if (obs.layout) {
      const byLayout = this.layoutMatch(obs.key, obs.layout, scored);
      if (byLayout)
        return finish({ ...base, screen_id: byLayout.screen_id, method: 'exact_key', similarity: byLayout.similarity, outcome: 'matched' });
    }
    // 3. Embedding within the bucket when the kind differs (the describer can waver between e.g. list and dashboard).
    const best = scored[0];
    if (best && best.similarity >= cfg.match_threshold) {
      return finish({ ...base, screen_id: best.screen_id, method: 'embedding', similarity: best.similarity, outcome: 'matched' });
    }
    // 4. Grey zone.
    // Grey-zone candidates must share the full identity key (area, kind, overlay).
    const candidates = scored
      .filter((c) => c.similarity >= cfg.grey_zone_floor && sameKey(this.screens.get(c.screen_id)!.key, obs.key))
      .slice(0, cfg.grey_zone_candidates);
    if (candidates.length > 0) {
      const top = candidates[0]!;
      if (hint?.grey_choice === 'none')
        return finish({ ...base, candidates, screen_id: null, method: 'new', similarity: null, outcome: 'new' });
      if (hint?.grey_choice === 'candidate' && hint.grey_choice_anchor_observation_id) {
        const chosen = this.screenOf(hint.grey_choice_anchor_observation_id);
        if (chosen) {
          return finish({
            ...base,
            candidates,
            screen_id: chosen.id,
            method: 'grey_zone',
            similarity: this.similarity(chosen, obs.vec),
            outcome: 'matched',
          });
        }
      }
      return finish({
        ...base,
        candidates,
        pending: true,
        screen_id: top.screen_id,
        method: 'grey_zone',
        similarity: top.similarity,
        outcome: 'grey_zone',
      });
    }
    return finish({ ...base, screen_id: null, method: 'new', similarity: null, outcome: 'new' });
  }

  /** Apply a decision; returns the screen id and whether it was created. */
  applyDecision(obs: ObsInput, d: Decision, hint: Hint | null): { screen_id: string; created: boolean } {
    this.vecs.set(obs.id, obs.vec);
    this.keys.set(obs.id, obs.key);
    if (obs.layout) this.layouts.set(obs.id, obs.layout);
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

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function sameKey(a: IdentityKey, b: IdentityKey): boolean {
  return norm(a.area) === norm(b.area) && a.kind === b.kind && norm(a.overlay) === norm(b.overlay);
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
