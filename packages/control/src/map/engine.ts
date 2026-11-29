// The derived map: incremental updates on every observation/step, and a full rebuild from raw data.
//
// Raw inputs (never rewritten): observations (+ vectors), observation_hints, steps, corrections, pair_resolutions.
// Derived outputs (rewritten by a rebuild): screens, screen_canonicals, screen_members, uncertain_pairs, step_edges,
// transitions, flows (+ vec_flow_intents). Derived ids are content hashes, so a rebuild reproduces them.
import {
  canonicalText,
  type Derivation,
  type EmbedderConfig,
  IDENTITY_VERSION,
  type IdentityKey,
  identityKey,
  type MapCorrection,
  type RpcResult,
  type Screen,
  type ScreenObservation,
  type Step,
  type UncertainPair,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { blobToVec, type Embedder, vecToBlob } from '../embedder/index.js';
import type { EventBus } from '../events.js';
import { deriveLayoutKey } from '../memory/identity.js';
import { all, derivationFromRow, json, observationToRow, one, type RowOf, screenFromRow, upsert } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError, notFound } from '../util/errors.js';
import { hashId, newId } from '../util/ids.js';
import { type Decision, type Hint, MATCHER_VERSION, MatchState, type MemberState, type ScreenState, sameKey } from './state.js';
import { VISUAL_VERSION, visualSignature } from './visual.js';
import { VisualPool } from './visual-pool.js';

export interface MapEngineDeps {
  db: Db;
  embedder: Embedder;
  clock: Clock;
  bus: EventBus;
  embedderConfig: () => EmbedderConfig;
  /** Screenshot bytes by sha256 (the blob store); null when missing. Without it the matcher runs on text only. */
  readImage?: (sha256: string) => Buffer | null;
  /** Where screenshots are decoded (default: a pool of worker threads, `VisualPool`). */
  visualPool?: VisualPool;
  log?: (msg: string) => void;
}

type IdentifyResult = RpcResult<'screen.identify'>;

const ACTION_KIND: Record<string, string> = {
  Tap: 'tap',
  DoubleClick: 'tap',
  RightClick: 'tap',
  Hover: 'hover',
  Input: 'input',
  ClearInput: 'input',
  KeyboardPress: 'key',
  Scroll: 'scroll',
  DragAndDrop: 'drag',
};

export class MapEngine {
  private states = new Map<string, MatchState>();
  /** Bumped when memberships are rewritten (`membershipEpoch`). */
  private epoch = 0;
  private readonly pool: VisualPool;

  constructor(private d: MapEngineDeps) {
    this.pool = d.visualPool ?? new VisualPool({ log: d.log });
  }

  /** Stop the screenshot decoding workers. */
  close(): void {
    this.pool.close();
  }

  private get db() {
    return this.d.db;
  }
  private now() {
    return this.d.clock.now().toISOString();
  }

  // ------------------------------------------------------------------------------------------- derivations

  mapVersion(projectId: string): number {
    return one<{ v: number | null }>(this.db, 'SELECT MAX(map_version) AS v FROM derivations WHERE project_id = ?', projectId)?.v ?? 0;
  }

  currentDerivation(projectId: string): Derivation | null {
    const r = one<RowOf<'derivations'>>(
      this.db,
      'SELECT * FROM derivations WHERE project_id = ? ORDER BY map_version DESC LIMIT 1',
      projectId,
    );
    return r ? derivationFromRow(r) : null;
  }

  private newDerivation(projectId: string, reason: Derivation['reason']): Derivation {
    const cfg = this.d.embedderConfig();
    const now = this.now();
    const drv: Derivation = {
      id: newId('derivation', this.d.clock.now().getTime()),
      project_id: projectId,
      reason,
      matcher_version: MATCHER_VERSION,
      embedder_model: this.d.embedder.model,
      match_threshold: cfg.match_threshold,
      started_at: now,
      finished_at: now,
      map_version: this.mapVersion(projectId) + 1,
    };
    upsert(this.db, 'derivations', { ...drv });
    return drv;
  }

  private published(drv: Derivation): Derivation {
    this.d.bus.publish(drv.project_id, { type: 'map.updated', map_version: drv.map_version });
    return drv;
  }

  // ------------------------------------------------------------------------------------------- state cache

  /** Load (or return cached) matching state for incremental updates: screens, canonicals, members, pairs. */
  private state(projectId: string): MatchState {
    const cached = this.states.get(projectId);
    if (cached) return cached;
    const st = new MatchState(projectId);
    for (const r of all<RowOf<'screens'>>(this.db, 'SELECT * FROM screens WHERE project_id = ? ORDER BY rowid', projectId)) {
      const extra = all<{ observation_id: string }>(
        this.db,
        'SELECT observation_id FROM screen_canonicals WHERE screen_id = ? ORDER BY rowid',
        r.id,
      ).map((x) => x.observation_id);
      const canonicals = [...new Set([r.canonical_observation_id, ...extra].filter(Boolean) as string[])];
      st.screens.set(r.id, {
        id: r.id,
        key: { area: r.key_area, kind: r.key_kind as IdentityKey['kind'], overlay: r.key_overlay },
        name: r.name,
        name_source: r.name_source as ScreenState['name_source'],
        canonicals,
      });
      for (const c of canonicals) {
        const v = this.vecOf(c);
        if (v) st.vecs.set(c, v);
        const sig = this.visualOf(c);
        if (sig) st.visuals.set(c, sig);
        const k = one<Pick<RowOf<'observations'>, 'key_area' | 'key_kind' | 'key_overlay' | 'description_json'>>(
          this.db,
          'SELECT key_area, key_kind, key_overlay, description_json FROM observations WHERE id = ?',
          c,
        );
        if (k) {
          const key: IdentityKey = { area: k.key_area, kind: k.key_kind as IdentityKey['kind'], overlay: k.key_overlay };
          st.keys.set(c, key);
          const layout = deriveLayoutKey(JSON.parse(k.description_json), key);
          if (layout) st.layouts.set(c, layout);
        }
      }
    }
    for (const m of all<RowOf<'screen_members'>>(
      this.db,
      'SELECT m.* FROM screen_members m JOIN observations o ON o.id = m.observation_id WHERE o.project_id = ?',
      projectId,
    )) {
      st.members.set(m.observation_id, { screen_id: m.screen_id, method: m.method as MemberState['method'], similarity: m.similarity });
    }
    for (const p of all<RowOf<'uncertain_pairs'>>(this.db, 'SELECT * FROM uncertain_pairs WHERE project_id = ?', projectId)) {
      const cand = st.screens.get(p.candidate_screen_id);
      if (!cand) continue;
      st.pairs.set(p.observation_id, {
        observation_id: p.observation_id,
        candidate_anchor_observation_id: cand.canonicals[0]!,
        similarity: p.similarity,
        grey_zone_choice: p.grey_zone_choice as UncertainPair['grey_zone_choice'],
      });
    }
    this.states.set(projectId, st);
    return st;
  }

  /** Run a write transaction; if it fails the cached in-memory state may be ahead of the DB, so drop it. */
  private guard(projectId: string, fn: () => void): void {
    try {
      this.db.transaction(fn)();
    } catch (e) {
      this.states.delete(projectId);
      throw e;
    }
  }

  /** Drop the cached state (after external writes such as the dev seed). */
  invalidate(projectId?: string): void {
    if (projectId) this.states.delete(projectId);
    else this.states.clear();
    this.epoch++;
  }

  /**
   * Changes whenever screen memberships may have been rewritten rather than appended to (a rebuild, an invalidation).
   * Readers that cache what they derived from memberships (steering's element candidates) start over when it moves.
   */
  membershipEpoch(): number {
    return this.epoch;
  }

  private vecOf(observationId: string): Float32Array | undefined {
    const r = one<{ embedding: Buffer }>(
      this.db,
      'SELECT v.embedding FROM vec_observations v JOIN observations o ON o.rowid = v.rowid WHERE o.id = ?',
      observationId,
    );
    return r ? blobToVec(r.embedding) : undefined;
  }

  /**
   * The observation's screenshot layout signature, from the cache table or computed from the stored image (and
   * cached). null without an image reader, while the image is not uploaded yet (retried later), or when it can't be
   * decoded (cached as such). Ingest and rebuild compute signatures beforehand on worker threads (`prepareVisuals`),
   * so this decodes on the main thread only for a canonical whose screenshot arrived after the project's map state
   * was loaded.
   */
  private visualOf(observationId: string): Uint8Array | null {
    const cached = one<{ version: number; signature: Buffer | null }>(
      this.db,
      'SELECT version, signature FROM observation_visuals WHERE observation_id = ?',
      observationId,
    );
    if (cached && cached.version === VISUAL_VERSION) return cached.signature ? new Uint8Array(cached.signature) : null;
    if (!this.d.readImage) return null;
    const r = one<{ image_json: string }>(this.db, 'SELECT image_json FROM observations WHERE id = ?', observationId);
    if (!r) return null;
    const bytes = this.d.readImage((JSON.parse(r.image_json) as { sha256: string }).sha256);
    if (!bytes) return null;
    return this.storeVisual(observationId, visualSignature(bytes));
  }

  /**
   * Compute missing layout signatures of a project's observations (before a rebuild reads them). The first rebuild
   * after an upgrade decodes every stored screenshot (~40 ms each): small batches, yielding in between, so control
   * keeps answering agents and the dashboard meanwhile.
   */
  private async ensureVisuals(projectId: string): Promise<void> {
    if (!this.d.readImage) return;
    await this.prepareVisuals(
      all<{ id: string; image_json: string }>(
        this.db,
        `SELECT o.id, o.image_json FROM observations o LEFT JOIN observation_visuals v ON v.observation_id = o.id
          WHERE o.project_id = ? AND (v.observation_id IS NULL OR v.version != ?) ORDER BY o.rowid`,
        projectId,
        VISUAL_VERSION,
      ),
    );
  }

  /**
   * Compute and store the signatures of these observations on the worker threads, a few at a time, so the main thread
   * only reads files and writes rows. Observations whose image is not uploaded yet are left for later.
   */
  private async prepareVisuals(rows: { id: string; image_json: string }[]): Promise<void> {
    if (!this.d.readImage) return;
    const BATCH = 8;
    for (let i = 0; i < rows.length; i += BATCH) {
      const done = await Promise.all(
        rows.slice(i, i + BATCH).map(async (r) => {
          const sha = (JSON.parse(r.image_json) as { sha256: string }).sha256;
          const sig = await this.signatureOfImage(sha);
          return sig === undefined ? null : { id: r.id, sig };
        }),
      );
      this.db.transaction(() => {
        for (const d of done) if (d && this.exists(d.id)) this.storeVisual(d.id, d.sig);
      })();
    }
  }

  /** Before the project's map state is loaded: compute its canonicals' missing signatures off the main thread. */
  private async prepareStateVisuals(projectId: string): Promise<void> {
    if (!this.d.readImage || this.states.has(projectId)) return;
    await this.prepareVisuals(
      all<{ id: string; image_json: string }>(
        this.db,
        `SELECT o.id, o.image_json FROM observations o LEFT JOIN observation_visuals v ON v.observation_id = o.id AND v.version = ?
          WHERE v.observation_id IS NULL AND o.id IN (
            SELECT canonical_observation_id FROM screens WHERE project_id = ?
            UNION SELECT c.observation_id FROM screen_canonicals c JOIN screens s ON s.id = c.screen_id WHERE s.project_id = ?)`,
        VISUAL_VERSION,
        projectId,
        projectId,
      ),
    );
  }

  /** The signature of a stored image, decoded on a worker thread; undefined while the image is not uploaded. */
  private async signatureOfImage(sha256: string): Promise<Uint8Array | null | undefined> {
    const bytes = this.d.readImage?.(sha256);
    if (!bytes) return undefined;
    return this.pool.signature(sha256, bytes);
  }

  private storeVisual(observationId: string, sig: Uint8Array | null): Uint8Array | null {
    this.db
      .prepare(
        `INSERT INTO observation_visuals (observation_id, version, signature) VALUES (?, ?, ?)
           ON CONFLICT (observation_id) DO UPDATE SET version = excluded.version, signature = excluded.signature`,
      )
      .run(observationId, VISUAL_VERSION, sig ? Buffer.from(sig) : null);
    return sig;
  }

  private hintOf(observationId: string): Hint | null {
    const r = one<RowOf<'observation_hints'>>(this.db, 'SELECT * FROM observation_hints WHERE observation_id = ?', observationId);
    return r
      ? {
          predicted_anchor_observation_id: r.predicted_anchor_observation_id,
          grey_choice: r.grey_choice as Hint['grey_choice'],
          grey_choice_anchor_observation_id: r.grey_choice_anchor_observation_id,
        }
      : null;
  }

  // ------------------------------------------------------------------------------------------- observations

  /**
   * Store an observation (idempotent by id), embed it and assign it to a screen. Used by the `observation` durable
   * message and by `screen.identify`; whichever arrives first decides, the other gets the same answer.
   */
  async ingestObservation(raw: ScreenObservation, predictedScreenId: string | null = null): Promise<IdentifyResult> {
    if (!this.exists(raw.id)) {
      const obs = this.withDerivedIdentity(raw);
      const [vec] = await this.d.embedder.embed([obs.canonical_text]);
      // Screenshots are decoded on worker threads before the synchronous part below.
      const visual = await this.signatureOfImage(obs.image.sha256);
      await this.prepareStateVisuals(obs.project_id);
      this.guard(obs.project_id, () => {
        if (this.exists(obs.id)) return;
        const st = this.state(obs.project_id);
        const info = this.db.prepare(
          `INSERT INTO observations (${Object.keys(observationToRow(obs, null)).join(', ')}) VALUES (${Object.keys(
            observationToRow(obs, null),
          )
            .map((k) => `@${k}`)
            .join(', ')})`,
        );
        const res = info.run(observationToRow(obs, this.d.embedder.model));
        this.db.prepare('UPDATE observations SET key_version = ? WHERE rowid = ?').run(IDENTITY_VERSION, res.lastInsertRowid);
        this.db
          .prepare('INSERT INTO vec_observations (rowid, project_id, embedding) VALUES (?, ?, ?)')
          .run(BigInt(res.lastInsertRowid), obs.project_id, vec!);
        const predicted = predictedScreenId ? st.screens.get(predictedScreenId) : undefined;
        const hint: Hint | null = predicted
          ? { predicted_anchor_observation_id: predicted.canonicals[0]!, grey_choice: null, grey_choice_anchor_observation_id: null }
          : null;
        if (hint) upsert(this.db, 'observation_hints', { observation_id: obs.id, ...hint, resolved_at: null });
        const input = {
          id: obs.id,
          project_id: obs.project_id,
          key: obs.identity_key,
          vec: vec!,
          layout: deriveLayoutKey(obs.description, obs.identity_key),
          visual: visual === undefined ? this.visualOf(obs.id) : this.storeVisual(obs.id, visual),
        };
        const prev = one<{ id: string }>(
          this.db,
          'SELECT id FROM observations WHERE session_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT 1',
          obs.session_id,
          res.lastInsertRowid,
        );
        const decision = st.decide(input, withScrollPrediction(hint, obs.scroll, prev?.id ?? null), this.d.embedderConfig());
        const { screen_id, created } = st.applyDecision(input, decision, hint);
        const drv = this.newDerivation(obs.project_id, 'incremental');
        if (created) this.writeScreen(st, st.screens.get(screen_id)!, drv.id);
        this.writeMember(obs.id, st, drv.id);
        const pair = st.pairs.get(obs.id);
        if (pair) this.writePair(st, obs.id, drv.id);
        this.refreshScreenStats([screen_id], drv.id);
        this.afterObservationAssigned(obs, drv.id);
        this.published(drv);
      });
      const step = one<Pick<RowOf<'steps'>, 'instruction'>>(
        this.db,
        "SELECT instruction FROM steps WHERE id = ? AND tool = 'act'",
        obs.step_id,
      );
      if (step) await this.refreshFlowsAsync(obs.project_id, [normaliseAction(step.instruction)]);
    }
    return this.identifyResult(raw.id);
  }

  // ------------------------------------------------------------------------------------------- identity (§22)

  private appNames(projectId: string): string[] {
    const p = one<{ name: string }>(this.db, 'SELECT name FROM projects WHERE id = ?', projectId);
    return p ? [p.name] : [];
  }

  /** Control derives the identity key and canonical text from the description; the agent's copies are hints. */
  withDerivedIdentity(obs: ScreenObservation): ScreenObservation {
    const identity_key = identityKey(obs.description, { appNames: this.appNames(obs.project_id) });
    return { ...obs, identity_key, canonical_text: canonicalText(obs.description, identity_key) };
  }

  /**
   * Re-derive identity keys of observations stored under an older IDENTITY_VERSION (or by another agent version).
   * Changed canonical texts are re-embedded by the next rebuild. Returns the number of observations whose key or
   * text changed.
   */
  rekey(projectId: string): number {
    const rows = all<
      Pick<RowOf<'observations'>, 'rowid' | 'id' | 'description_json' | 'key_area' | 'key_kind' | 'key_overlay' | 'canonical_text'>
    >(
      this.db,
      'SELECT rowid, id, description_json, key_area, key_kind, key_overlay, canonical_text FROM observations WHERE project_id = ? AND key_version < ?',
      projectId,
      IDENTITY_VERSION,
    );
    const ctx = { appNames: this.appNames(projectId) };
    let changed = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        const d = JSON.parse(r.description_json);
        const key = identityKey(d, ctx);
        const text = canonicalText(d, key);
        const textChanged = text !== r.canonical_text;
        if (textChanged || key.area !== r.key_area || key.kind !== r.key_kind || key.overlay !== r.key_overlay) changed++;
        this.db
          .prepare(
            `UPDATE observations SET key_area = ?, key_kind = ?, key_overlay = ?, canonical_text = ?, key_version = ?,
               embedding_model = CASE WHEN ? THEN NULL ELSE embedding_model END WHERE rowid = ?`,
          )
          .run(key.area, key.kind, key.overlay, text, IDENTITY_VERSION, textChanged ? 1 : 0, r.rowid);
      }
    })();
    if (rows.length > 0) this.invalidate(projectId);
    return changed;
  }

  /** On start: re-derive stale identity keys and rebuild the projects whose keys changed. */
  async upgradeIdentity(): Promise<{ project_id: string; changed: number }[]> {
    const projects = all<{ project_id: string }>(
      this.db,
      'SELECT DISTINCT project_id FROM observations WHERE key_version < ?',
      IDENTITY_VERSION,
    );
    const out: { project_id: string; changed: number }[] = [];
    for (const { project_id } of projects) {
      const changed = this.rekey(project_id);
      if (changed > 0) await this.rebuild(project_id, 'matcher_change');
      out.push({ project_id, changed });
    }
    return out;
  }

  /**
   * One-time merge for maps built before the layout rule (MATCHER_VERSION `+layout`): screens with the same identity
   * key whose canonicals share a layout key are one page with different data (e.g. "Board › Dashboard (2)", the board
   * filtered to another project). Each group becomes one ordinary merge correction (created by `system:layout-merge`,
   * undoable from the corrections list); history is not rewritten. A project is done once, so a later user split of
   * such screens stays split. Returns the corrections created per project.
   */
  async mergeLayoutVariants(): Promise<{ project_id: string; merged: number }[]> {
    const marker = 'internal:map.layout_merge.v1';
    const doneRow = one<{ value_json: string }>(this.db, 'SELECT value_json FROM settings WHERE key = ?', marker);
    const done = new Set<string>(doneRow ? (JSON.parse(doneRow.value_json) as string[]) : []);
    const projects = all<{ project_id: string }>(this.db, 'SELECT DISTINCT project_id FROM screens').map((r) => r.project_id);
    const out: { project_id: string; merged: number }[] = [];
    for (const projectId of projects) {
      if (done.has(projectId)) continue;
      let merged = 0;
      for (const group of this.layoutGroups(projectId)) {
        await this.createCorrection(
          projectId,
          {
            kind: 'merge',
            anchor_observation_ids: group.map((s) => s.canonicals[0]!),
            name: null,
            screen_ids_at_time: group.map((s) => s.id),
          },
          'system:layout-merge',
        );
        merged++;
      }
      done.add(projectId);
      upsert(this.db, 'settings', { key: marker, value_json: json([...done]), updated_at: this.now() });
      out.push({ project_id: projectId, merged });
    }
    return out;
  }

  /**
   * One-time cleanup of maps built by an older matcher (identity v3). For each project not done yet (or all, with
   * `force`):
   * 1. remember the current screens (which observations each one holds);
   * 2. re-derive the keys and replay the map with the current matcher (`rebuild`);
   * 3. every group of old screens the replay joined into one, plus screens that are one page by the v3 rules but the
   *    replay order left apart (`duplicateGroups`), becomes one ordinary merge correction (`system:identity-v3`).
   * The corrections keep the merges through any later replay (also by an older control), show in the corrections
   * list and can be undone one by one; user corrections replay as before. Pairs of screens a user split or reviewed
   * as "different" are never merged. Returns, per project, the screen and open-pair counts before and after and the
   * merged groups (old screen names).
   */
  async mergeIdentityDuplicates(opts: { projectIds?: string[]; force?: boolean } = {}): Promise<IdentityCleanup[]> {
    const marker = 'internal:map.identity_merge.v3';
    const doneRow = one<{ value_json: string }>(this.db, 'SELECT value_json FROM settings WHERE key = ?', marker);
    const done = new Set<string>(doneRow ? (JSON.parse(doneRow.value_json) as string[]) : []);
    const projects =
      opts.projectIds ?? all<{ project_id: string }>(this.db, 'SELECT DISTINCT project_id FROM observations').map((r) => r.project_id);
    const out: IdentityCleanup[] = [];
    for (const projectId of projects) {
      if (done.has(projectId) && !opts.force) continue;
      const counts = () => ({
        screens: one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM screens WHERE project_id = ?', projectId)!.n,
        open_pairs: one<{ n: number }>(
          this.db,
          "SELECT COUNT(*) AS n FROM uncertain_pairs WHERE project_id = ? AND status = 'open'",
          projectId,
        )!.n,
      });
      const before = counts();
      // 1. The old map: screen per observation, canonical and name per screen.
      const oldScreen = new Map(
        all<{ observation_id: string; screen_id: string }>(
          this.db,
          'SELECT m.observation_id, m.screen_id FROM screen_members m JOIN screens s ON s.id = m.screen_id WHERE s.project_id = ?',
          projectId,
        ).map((r) => [r.observation_id, r.screen_id]),
      );
      const oldInfo = new Map(
        all<{ id: string; name: string; canonical_observation_id: string | null; rowid: number }>(
          this.db,
          'SELECT rowid, id, name, canonical_observation_id FROM screens WHERE project_id = ?',
          projectId,
        ).map((r) => [r.id, r]),
      );
      // 2. Replay with the current matcher.
      await this.rebuild(projectId, 'matcher_change');
      // 3. Old screens the replay joined, then what the replay order left apart.
      const st = this.state(projectId);
      const apart = this.keptApart(projectId, (o) => oldScreen.get(o));
      const groups: { anchors: string[]; screen_ids: string[]; names: string[] }[] = [];
      for (const sc of st.screens.values()) {
        const olds = new Set<string>();
        for (const [obsId, m] of st.members) if (m.screen_id === sc.id && oldScreen.has(obsId)) olds.add(oldScreen.get(obsId)!);
        const ordered = [...olds]
          .map((id) => oldInfo.get(id)!)
          .filter((o) => o?.canonical_observation_id)
          .sort((a, b) => a.rowid - b.rowid);
        if (ordered.length < 2) continue;
        if (ordered.some((a, i) => ordered.slice(i + 1).some((b) => apart.has(pairKey(a.id, b.id))))) continue;
        groups.push({
          anchors: ordered.map((o) => o.canonical_observation_id!),
          screen_ids: ordered.map((o) => o.id),
          names: ordered.map((o) => o.name),
        });
      }
      for (const g of this.duplicateGroups(projectId)) {
        groups.push({ anchors: g.map((s) => s.canonicals[0]!), screen_ids: g.map((s) => s.id), names: g.map((s) => s.name) });
      }
      if (groups.length > 0)
        await this.createCorrections(
          projectId,
          groups.map((g) => ({ kind: 'merge', anchor_observation_ids: g.anchors, name: null, screen_ids_at_time: g.screen_ids })),
          'system:identity-v3',
        );
      done.add(projectId);
      upsert(this.db, 'settings', { key: marker, value_json: json([...done]), updated_at: this.now() });
      out.push({ project_id: projectId, before, after: counts(), merged: groups.length, groups: groups.map((g) => g.names) });
    }
    return out;
  }

  /**
   * Groups (oldest screen first) of screens in the current map that are one page by the v3 rules
   * (`MatchState.samePage`), except pairs of screens a user kept apart.
   */
  duplicateGroups(projectId: string): ScreenState[][] {
    const st = this.state(projectId);
    const cfg = this.d.embedderConfig();
    const screens = [...st.screens.values()];
    const apart = this.keptApart(projectId, (o) => st.screenOf(o)?.id);
    // Union-find over the same-page relation; a group never joins two screens kept apart.
    const groupOf = new Map<string, ScreenState[]>(screens.map((s) => [s.id, [s]]));
    for (let i = 0; i < screens.length; i++) {
      for (let j = i + 1; j < screens.length; j++) {
        const a = groupOf.get(screens[i]!.id)!;
        const b = groupOf.get(screens[j]!.id)!;
        if (a === b || !st.samePage(screens[i]!, screens[j]!, cfg)) continue;
        if (a.some((x) => b.some((y) => apart.has(pairKey(x.id, y.id))))) continue;
        const merged = [...a, ...b];
        for (const s of merged) groupOf.set(s.id, merged);
      }
    }
    const order = new Map(screens.map((s, i) => [s.id, i]));
    return unique([...groupOf.values()])
      .filter((g) => g.length > 1)
      .map((g) => [...g].sort((x, y) => order.get(x.id)! - order.get(y.id)!))
      .sort((x, y) => order.get(x[0]!.id)! - order.get(y[0]!.id)!);
  }

  /** Pairs of screens (`pairKey`) a user kept apart: a split put them in different groups, or a review said "different". */
  private keptApart(projectId: string, screenOf: (observationId: string) => string | undefined): Set<string> {
    const apart = new Set<string>();
    for (const r of all<{ change_json: string }>(
      this.db,
      "SELECT change_json FROM corrections WHERE project_id = ? AND kind = 'split' AND undone_at IS NULL",
      projectId,
    )) {
      const groups = (JSON.parse(r.change_json) as { groups: string[][] }).groups.map((g) =>
        unique(g.map(screenOf).filter((x): x is string => !!x)),
      );
      for (let i = 0; i < groups.length; i++)
        for (let j = i + 1; j < groups.length; j++)
          for (const a of groups[i]!) for (const b of groups[j]!) if (a !== b) apart.add(pairKey(a, b));
    }
    for (const r of all<{ observation_id: string; candidate_anchor: string | null }>(
      this.db,
      `SELECT p.observation_id, s.canonical_observation_id AS candidate_anchor FROM pair_resolutions r
         JOIN uncertain_pairs p ON p.observation_id = r.observation_id JOIN screens s ON s.id = p.candidate_screen_id
        WHERE r.project_id = ? AND r.same = 0`,
      projectId,
    )) {
      const a = screenOf(r.observation_id);
      const b = r.candidate_anchor ? screenOf(r.candidate_anchor) : undefined;
      if (a && b && a !== b) apart.add(pairKey(a, b));
    }
    return apart;
  }

  /** Groups (oldest screen first) of same-key screens that share a canonical layout key. */
  layoutGroups(projectId: string): ScreenState[][] {
    const st = this.state(projectId);
    const groups: ScreenState[][] = [];
    for (const sc of st.screens.values()) {
      const layouts = new Set(sc.canonicals.map((o) => st.layouts.get(o)).filter((l): l is string => !!l));
      if (layouts.size === 0) continue;
      const g = groups.find(
        (g) => sameKey(g[0]!.key, sc.key) && g.some((o) => o.canonicals.some((c) => layouts.has(st.layouts.get(c) ?? ''))),
      );
      if (g) g.push(sc);
      else groups.push([sc]);
    }
    return groups.filter((g) => g.length > 1);
  }

  /** Store raw observations with their vectors without deriving anything (dev seed; follow with a rebuild or derived import). */
  async importObservations(list: ScreenObservation[]): Promise<void> {
    const fresh = list.filter((o) => !this.exists(o.id));
    const vecs = await this.d.embedder.embed(fresh.map((o) => o.canonical_text));
    this.db.transaction(() => {
      fresh.forEach((o, i) => {
        const row = observationToRow(o, this.d.embedder.model);
        const cols = Object.keys(row);
        const res = this.db
          .prepare(`INSERT INTO observations (${cols.join(', ')}) VALUES (${cols.map((k) => `@${k}`).join(', ')})`)
          .run(row);
        this.db
          .prepare('INSERT INTO vec_observations (rowid, project_id, embedding) VALUES (?, ?, ?)')
          .run(BigInt(res.lastInsertRowid), o.project_id, vecs[i]!);
      });
    })();
    for (const p of new Set(list.map((o) => o.project_id))) this.invalidate(p);
  }

  exists(observationId: string): boolean {
    return !!one(this.db, 'SELECT 1 FROM observations WHERE id = ?', observationId);
  }

  /** The identify answer for a stored observation, computed from the current derived state. */
  identifyResult(observationId: string): IdentifyResult {
    const obs = one<Pick<RowOf<'observations'>, 'project_id'>>(this.db, 'SELECT project_id FROM observations WHERE id = ?', observationId);
    if (!obs) throw notFound('observation', observationId);
    const st = this.state(obs.project_id);
    const member = st.members.get(observationId);
    const screen = member ? st.screens.get(member.screen_id) : undefined;
    if (!member || !screen) throw new ControlError('internal', `observation ${observationId} has no screen`);
    const hint = this.hintOf(observationId);
    const predicted = hint?.predicted_anchor_observation_id ? st.screenOf(hint.predicted_anchor_observation_id) : undefined;
    const unexpected = !!predicted && predicted.id !== screen.id;
    const visits = this.visits(screen.id);
    const pair = st.pairs.get(observationId);
    if (pair && member.method === 'grey_zone' && !hint?.grey_choice) {
      // The same candidates `decide` weighed (`MatchState.greyZoneCandidates`), against the current screens.
      const input = {
        key: st.keys.get(observationId) ?? this.keyOf(observationId),
        vec: st.vecs.get(observationId) ?? this.vecOf(observationId)!,
        visual: st.visuals.get(observationId) ?? this.visualOf(observationId),
      };
      const candidates = st.greyZoneCandidates(input, this.d.embedderConfig()).flatMap((c) => {
        const s = st.screens.get(c.screen_id);
        return s ? [{ screen_id: s.id, name: s.name, canonical_text: this.canonicalTextOf(s), similarity: c.similarity }] : [];
      });
      return { outcome: 'grey_zone', screen: null, similarity: member.similarity, candidates, unexpected };
    }
    const isNew = screen.canonicals[0] === observationId && (member.method === 'new' || member.method === 'grey_zone');
    return {
      outcome: isNew ? 'new' : 'matched',
      screen: { screen_id: screen.id, name: screen.name, visits },
      similarity: member.similarity,
      candidates: [],
      unexpected,
    };
  }

  private keyOf(observationId: string): IdentityKey {
    const k = one<Pick<RowOf<'observations'>, 'key_area' | 'key_kind' | 'key_overlay'>>(
      this.db,
      'SELECT key_area, key_kind, key_overlay FROM observations WHERE id = ?',
      observationId,
    )!;
    return { area: k.key_area, kind: k.key_kind as IdentityKey['kind'], overlay: k.key_overlay };
  }

  private visits(screenId: string): number {
    return one<{ visit_count: number }>(this.db, 'SELECT visit_count FROM screens WHERE id = ?', screenId)?.visit_count ?? 0;
  }

  private canonicalTextOf(s: ScreenState): string {
    return (
      one<{ canonical_text: string }>(this.db, 'SELECT canonical_text FROM observations WHERE id = ?', s.canonicals[0])?.canonical_text ??
      ''
    );
  }

  /** The agent's grey-zone vision check: a candidate, or null for "none of these". */
  async resolveGreyZone(observationId: string, choiceScreenId: string | null): Promise<RpcResult<'screen.resolve_grey_zone'>> {
    const obs = one<Pick<RowOf<'observations'>, 'project_id'>>(this.db, 'SELECT project_id FROM observations WHERE id = ?', observationId);
    if (!obs) throw notFound('observation', observationId);
    const st = this.state(obs.project_id);
    let anchor: string | null = null;
    if (choiceScreenId) {
      const s = st.screens.get(choiceScreenId);
      if (!s) throw notFound('screen', choiceScreenId);
      anchor = s.canonicals[0]!;
    }
    const prev = this.hintOf(observationId);
    const hint: Hint = {
      predicted_anchor_observation_id: prev?.predicted_anchor_observation_id ?? null,
      grey_choice: choiceScreenId ? 'candidate' : 'none',
      grey_choice_anchor_observation_id: anchor,
    };
    upsert(this.db, 'observation_hints', { observation_id: observationId, ...hint, resolved_at: this.now() });
    const member = st.members.get(observationId);
    if (member && member.screen_id === choiceScreenId) {
      // The provisional assignment was right: only the pair's choice changes.
      this.db.transaction(() => {
        const pair = st.pairs.get(observationId);
        if (pair) pair.grey_zone_choice = 'candidate';
        const drv = this.newDerivation(obs.project_id, 'incremental');
        if (pair) this.writePair(st, observationId, drv.id);
        this.published(drv);
      })();
    } else {
      // A different answer changes what later observations matched against: replay from raw.
      await this.rebuild(obs.project_id, 'incremental');
    }
    const after = this.state(obs.project_id);
    const s = after.screenOf(observationId)!;
    return { screen_id: s.id, name: s.name, is_new: s.canonicals[0] === observationId };
  }

  // ------------------------------------------------------------------------------------------- steps

  /** Call after a step is stored: derive its edge (and the next one's, in case steps arrived out of order). */
  async onStep(step: Step): Promise<void> {
    this.db.transaction(() => {
      const drv = this.newDerivation(step.project_id, 'incremental');
      const touched = new Set<string>([step.id]);
      const next = one<{ id: string }>(
        this.db,
        'SELECT id FROM steps WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 1',
        step.session_id,
        step.seq,
      );
      if (next) touched.add(next.id);
      this.refreshEdges([...touched], drv.id);
      this.published(drv);
    })();
    if (step.tool === 'act') await this.refreshFlowsAsync(step.project_id, [normaliseAction(step.instruction)]);
  }

  private afterObservationAssigned(obs: ScreenObservation, drvId: string): void {
    const step = one<{ id: string; session_id: string; seq: number }>(
      this.db,
      'SELECT id, session_id, seq FROM steps WHERE id = ?',
      obs.step_id,
    );
    if (!step) return;
    const ids = [step.id];
    const next = one<{ id: string }>(
      this.db,
      'SELECT id FROM steps WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 1',
      step.session_id,
      step.seq,
    );
    if (next) ids.push(next.id);
    this.refreshEdges(ids, drvId);
  }

  // ------------------------------------------------------------------------------------------- corrections

  async createCorrection(projectId: string, change: MapCorrection['change'], createdBy: string): Promise<MapCorrection> {
    const anchors =
      change.kind === 'merge'
        ? change.anchor_observation_ids
        : change.kind === 'split'
          ? change.groups.flat()
          : [change.anchor_observation_id];
    for (const a of anchors) {
      const r = one<Pick<RowOf<'observations'>, 'project_id'>>(this.db, 'SELECT project_id FROM observations WHERE id = ?', a);
      if (!r || r.project_id !== projectId) throw new ControlError('bad_request', `observation ${a} is not in project ${projectId}`);
    }
    const c: MapCorrection = {
      id: newId('correction', this.d.clock.now().getTime()),
      project_id: projectId,
      created_at: this.now(),
      created_by: createdBy,
      undone_at: null,
      change,
    };
    const after = one<{ r: number | null }>(this.db, 'SELECT MAX(rowid) AS r FROM observations WHERE project_id = ?', projectId)?.r ?? 0;
    upsert(this.db, 'corrections', {
      id: c.id,
      project_id: projectId,
      kind: change.kind,
      change_json: json(change),
      created_at: c.created_at,
      created_by: createdBy,
      undone_at: null,
      after_observation_rowid: after,
    });
    await this.rebuild(projectId, 'correction');
    return c;
  }

  /** Several corrections at once, replayed with one rebuild (system cleanups). */
  async createCorrections(projectId: string, changes: MapCorrection['change'][], createdBy: string): Promise<void> {
    const after = one<{ r: number | null }>(this.db, 'SELECT MAX(rowid) AS r FROM observations WHERE project_id = ?', projectId)?.r ?? 0;
    this.db.transaction(() => {
      changes.forEach((change, i) => {
        upsert(this.db, 'corrections', {
          id: newId('correction', this.d.clock.now().getTime() + i),
          project_id: projectId,
          kind: change.kind,
          change_json: json(change),
          created_at: this.now(),
          created_by: createdBy,
          undone_at: null,
          after_observation_rowid: after,
        });
      });
    })();
    await this.rebuild(projectId, 'correction');
  }

  async undoCorrection(correctionId: string): Promise<MapCorrection> {
    const r = one<RowOf<'corrections'>>(this.db, 'SELECT * FROM corrections WHERE id = ?', correctionId);
    if (!r) throw notFound('correction', correctionId);
    if (r.undone_at) throw new ControlError('conflict', `correction ${correctionId} is already undone`);
    this.db.prepare('UPDATE corrections SET undone_at = ? WHERE id = ?').run(this.now(), correctionId);
    await this.rebuild(r.project_id, 'correction');
    const u = one<RowOf<'corrections'>>(this.db, 'SELECT * FROM corrections WHERE id = ?', correctionId)!;
    return {
      id: u.id,
      project_id: u.project_id,
      created_at: u.created_at,
      created_by: u.created_by,
      undone_at: u.undone_at,
      change: JSON.parse(u.change_json),
    };
  }

  /** User review of an uncertain pair: same → merge into the candidate; different → split it out. */
  async resolvePair(pairId: string, same: boolean, by: string): Promise<UncertainPair> {
    const p = one<RowOf<'uncertain_pairs'>>(this.db, 'SELECT * FROM uncertain_pairs WHERE id = ?', pairId);
    if (!p) throw notFound('uncertain pair', pairId);
    const st = this.state(p.project_id);
    const assigned = st.screenOf(p.observation_id);
    const candidate = st.screens.get(p.candidate_screen_id);
    let correctionId: string | null = null;
    if (assigned && candidate) {
      if (same && assigned.id !== candidate.id) {
        const c = await this.createCorrection(
          p.project_id,
          {
            kind: 'merge',
            anchor_observation_ids: [candidate.canonicals[0]!, p.observation_id],
            name: null,
            screen_ids_at_time: [candidate.id, assigned.id],
          },
          by,
        );
        correctionId = c.id;
      } else if (!same && assigned.id === candidate.id && candidate.canonicals[0] !== p.observation_id) {
        const c = await this.createCorrection(
          p.project_id,
          { kind: 'split', groups: [[candidate.canonicals[0]!], [p.observation_id]], names: null, screen_id_at_time: candidate.id },
          by,
        );
        correctionId = c.id;
      }
    }
    upsert(this.db, 'pair_resolutions', {
      observation_id: p.observation_id,
      project_id: p.project_id,
      same: same ? 1 : 0,
      correction_id: correctionId,
      resolved_at: this.now(),
    });
    const st2 = this.state(p.project_id);
    this.db.transaction(() => {
      const drv = this.newDerivation(p.project_id, 'correction');
      if (st2.pairs.has(p.observation_id)) this.writePair(st2, p.observation_id, drv.id);
      this.published(drv);
    })();
    const out = one<RowOf<'uncertain_pairs'>>(this.db, 'SELECT * FROM uncertain_pairs WHERE observation_id = ?', p.observation_id);
    if (!out) throw notFound('uncertain pair', pairId);
    return pairFromRowStrict(out);
  }

  /** Undo a review decision: drop the resolution and undo the merge/split it created, so the pair is open again. */
  async reopenPair(pairId: string): Promise<UncertainPair> {
    const p = one<RowOf<'uncertain_pairs'>>(this.db, 'SELECT * FROM uncertain_pairs WHERE id = ?', pairId);
    if (!p) throw notFound('uncertain pair', pairId);
    const res = one<RowOf<'pair_resolutions'>>(this.db, 'SELECT * FROM pair_resolutions WHERE observation_id = ?', p.observation_id);
    if (!res) throw new ControlError('conflict', `uncertain pair ${pairId} is already open`);
    this.db.prepare('DELETE FROM pair_resolutions WHERE observation_id = ?').run(p.observation_id);
    const cor = res.correction_id
      ? one<Pick<RowOf<'corrections'>, 'undone_at'>>(this.db, 'SELECT undone_at FROM corrections WHERE id = ?', res.correction_id)
      : undefined;
    if (cor && !cor.undone_at && res.correction_id) {
      // The rebuild replays without the correction and re-derives the pair (status open: no resolution row).
      await this.undoCorrection(res.correction_id);
    } else {
      const st = this.state(p.project_id);
      this.db.transaction(() => {
        const drv = this.newDerivation(p.project_id, 'correction');
        if (st.pairs.has(p.observation_id)) this.writePair(st, p.observation_id, drv.id);
        this.published(drv);
      })();
    }
    const out = one<RowOf<'uncertain_pairs'>>(this.db, 'SELECT * FROM uncertain_pairs WHERE observation_id = ?', p.observation_id);
    if (!out) throw notFound('uncertain pair', pairId);
    return pairFromRowStrict(out);
  }

  // ------------------------------------------------------------------------------------------- rebuild

  /** Delete the derived layer and replay all raw data. Embeds anything not yet embedded with the current model. */
  async rebuild(projectId: string, reason: Derivation['reason'] = 'manual'): Promise<Derivation> {
    this.rekey(projectId);
    const model = this.d.embedder.model;
    const stale = all<Pick<RowOf<'observations'>, 'rowid' | 'id' | 'canonical_text'>>(
      this.db,
      'SELECT o.rowid, o.id, o.canonical_text FROM observations o LEFT JOIN vec_observations v ON v.rowid = o.rowid WHERE o.project_id = ? AND (o.embedding_model IS NOT ? OR v.rowid IS NULL)',
      projectId,
      model,
    );
    if (stale.length > 0) {
      const vecs = await this.d.embedder.embed(stale.map((r) => r.canonical_text));
      this.db.transaction(() => {
        stale.forEach((r, i) => {
          this.db.prepare('DELETE FROM vec_observations WHERE rowid = ?').run(BigInt(r.rowid));
          this.db
            .prepare('INSERT INTO vec_observations (rowid, project_id, embedding) VALUES (?, ?, ?)')
            .run(BigInt(r.rowid), projectId, vecs[i]!);
          this.db.prepare('UPDATE observations SET embedding_model = ? WHERE rowid = ?').run(model, r.rowid);
        });
      })();
    }
    await this.ensureIntentVecs(projectId);
    await this.ensureVisuals(projectId);

    let drv!: Derivation;
    this.db.transaction(() => {
      drv = this.newDerivation(projectId, reason);
      const cfg = this.d.embedderConfig();
      const st = new MatchState(projectId);
      const obsRows = all<
        Pick<
          RowOf<'observations'>,
          'rowid' | 'id' | 'session_id' | 'scroll_json' | 'description_json' | 'key_area' | 'key_kind' | 'key_overlay'
        > &
          Pick<RowOf<'observation_hints'>, 'grey_choice'> & {
            embedding: Buffer;
            predicted_anchor_observation_id: string | null;
            grey_choice_anchor_observation_id: string | null;
            visual: Buffer | null;
          }
      >(
        this.db,
        `SELECT o.rowid AS rowid, o.id, o.session_id, o.scroll_json, o.description_json, o.key_area, o.key_kind, o.key_overlay, v.embedding, h.predicted_anchor_observation_id,
                h.grey_choice, h.grey_choice_anchor_observation_id, ov.signature AS visual
           FROM observations o JOIN vec_observations v ON v.rowid = o.rowid
           LEFT JOIN observation_hints h ON h.observation_id = o.id
           LEFT JOIN observation_visuals ov ON ov.observation_id = o.id AND ov.version = ${VISUAL_VERSION}
          WHERE o.project_id = ? ORDER BY o.rowid`,
        projectId,
      );
      const corrections = all<RowOf<'corrections'>>(
        this.db,
        'SELECT * FROM corrections WHERE project_id = ? AND undone_at IS NULL ORDER BY after_observation_rowid, created_at, id',
        projectId,
      ).map((r) => ({ after: r.after_observation_rowid as number, c: { ...r, change: JSON.parse(r.change_json) } as MapCorrection }));
      let ci = 0;
      const lastObsOfSession = new Map<string, string>();
      for (const r of obsRows) {
        while (ci < corrections.length && corrections[ci]!.after < r.rowid) st.applyCorrection(corrections[ci++]!.c);
        const key: IdentityKey = { area: r.key_area, kind: r.key_kind as IdentityKey['kind'], overlay: r.key_overlay };
        const input = {
          id: r.id,
          project_id: projectId,
          key,
          vec: blobToVec(r.embedding),
          layout: deriveLayoutKey(JSON.parse(r.description_json), key),
          visual: r.visual ? new Uint8Array(r.visual as Buffer) : null,
        };
        const hint: Hint | null =
          r.predicted_anchor_observation_id || r.grey_choice
            ? {
                predicted_anchor_observation_id: r.predicted_anchor_observation_id,
                grey_choice: r.grey_choice as Hint['grey_choice'],
                grey_choice_anchor_observation_id: r.grey_choice_anchor_observation_id,
              }
            : null;
        const prev = lastObsOfSession.get(r.session_id) ?? null;
        lastObsOfSession.set(r.session_id, r.id);
        const decision: Decision = st.decide(input, withScrollPrediction(hint, JSON.parse(r.scroll_json), prev), cfg);
        st.applyDecision(input, decision, hint);
      }
      while (ci < corrections.length) st.applyCorrection(corrections[ci++]!.c);

      this.clearDerived(projectId);
      this.epoch++;
      for (const s of st.screens.values()) this.writeScreen(st, s, drv.id);
      for (const obsId of st.members.keys()) this.writeMember(obsId, st, drv.id);
      // Resolved pairs first: an open pair for a pair of screens the user already decided is not asked again.
      const resolved = new Set(
        all<{ observation_id: string }>(this.db, 'SELECT observation_id FROM pair_resolutions WHERE project_id = ?', projectId).map(
          (r) => r.observation_id,
        ),
      );
      const pairIds = [...st.pairs.keys()];
      for (const obsId of pairIds.filter((o) => resolved.has(o))) this.writePair(st, obsId, drv.id);
      for (const obsId of pairIds.filter((o) => !resolved.has(o))) this.writePair(st, obsId, drv.id);
      this.refreshScreenStats([...st.screens.keys()], drv.id);
      const steps = all<{ id: string }>(this.db, 'SELECT id FROM steps WHERE project_id = ? ORDER BY rowid', projectId).map((r) => r.id);
      this.refreshEdges(steps, drv.id);
      this.recomputeFlows(projectId, drv.id);
      this.states.set(projectId, st);
    })();
    return this.published(drv);
  }

  private clearDerived(projectId: string): void {
    const db = this.db;
    db.prepare('DELETE FROM uncertain_pairs WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM screen_members WHERE observation_id IN (SELECT id FROM observations WHERE project_id = ?)').run(projectId);
    db.prepare('DELETE FROM step_edges WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM transitions WHERE project_id = ?').run(projectId);
    for (const r of all<{ rowid: number }>(db, 'SELECT rowid FROM flows WHERE project_id = ?', projectId)) {
      db.prepare('DELETE FROM vec_flow_intents WHERE rowid = ?').run(BigInt(r.rowid));
    }
    db.prepare('DELETE FROM flows WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM screen_canonicals WHERE screen_id IN (SELECT id FROM screens WHERE project_id = ?)').run(projectId);
    db.prepare('DELETE FROM screens WHERE project_id = ?').run(projectId);
  }

  // ------------------------------------------------------------------------------------------- writers

  private writeScreen(st: MatchState, s: ScreenState, drvId: string): void {
    const canon = one<Pick<RowOf<'observations'>, 'canonical_text' | 'image_json' | 'key_area' | 'key_kind' | 'key_overlay'>>(
      this.db,
      'SELECT canonical_text, image_json, key_area, key_kind, key_overlay FROM observations WHERE id = ?',
      s.canonicals[0],
    );
    const prev = one<RowOf<'screens'>>(this.db, 'SELECT * FROM screens WHERE id = ?', s.id);
    const row = {
      id: s.id,
      project_id: st.projectId,
      name: s.name,
      name_source: s.name_source,
      key_area: s.key.area,
      key_kind: s.key.kind,
      key_overlay: s.key.overlay,
      canonical_observation_id: s.canonicals[0] ?? null,
      canonical_text: canon?.canonical_text ?? '',
      thumbnail_json: canon?.image_json ?? null,
      visit_count: prev?.visit_count ?? 0,
      observation_count: prev?.observation_count ?? 0,
      first_seen_at: prev?.first_seen_at ?? null,
      last_seen_at: prev?.last_seen_at ?? null,
      regions_seen_json: prev?.regions_seen_json ?? '[]',
      has_unseen_scroll: prev?.has_unseen_scroll ?? 0,
      seed_only: 0,
      changed_in_build: null,
      derivation_id: drvId,
    };
    if (prev) {
      this.db
        .prepare(
          `UPDATE screens SET name=@name, name_source=@name_source, key_area=@key_area, key_kind=@key_kind, key_overlay=@key_overlay,
             canonical_observation_id=@canonical_observation_id, canonical_text=@canonical_text, thumbnail_json=@thumbnail_json,
             derivation_id=@derivation_id WHERE id=@id`,
        )
        .run(row);
    } else {
      upsert(this.db, 'screens', row);
    }
    this.db.prepare('DELETE FROM screen_canonicals WHERE screen_id = ?').run(s.id);
    for (const c of s.canonicals) {
      upsert(this.db, 'screen_canonicals', { observation_id: c, screen_id: s.id, derivation_id: drvId });
    }
  }

  private writeMember(obsId: string, st: MatchState, drvId: string): void {
    const m = st.members.get(obsId)!;
    upsert(this.db, 'screen_members', {
      observation_id: obsId,
      screen_id: m.screen_id,
      method: m.method,
      similarity: m.similarity,
      derivation_id: drvId,
    });
  }

  /**
   * Write an observation's uncertain pair when it is a real question for the review queue (identity v3), or when the
   * user already answered it (history; `reopenPair` needs the row):
   * - never a self-pair: an observation already in its candidate screen (the vision check or the matcher said same,
   *   or a merge made them one) asks nothing;
   * - one open pair per pair of screens, and none once the user decided that pair of screens.
   * Returns whether a row was written.
   */
  private writePair(st: MatchState, obsId: string, drvId: string): boolean {
    const p = st.pairs.get(obsId)!;
    const res = one<RowOf<'pair_resolutions'>>(this.db, 'SELECT * FROM pair_resolutions WHERE observation_id = ?', obsId);
    const assigned = st.screenOf(obsId);
    const candidate = st.screenOf(p.candidate_anchor_observation_id);
    if (!assigned || !candidate) return false;
    if (!res) {
      if (assigned.id === candidate.id) {
        this.db.prepare('DELETE FROM uncertain_pairs WHERE observation_id = ?').run(obsId);
        return false;
      }
      const other = one<{ 1: number }>(
        this.db,
        `SELECT 1 FROM uncertain_pairs WHERE project_id = ? AND observation_id != ? AND
           ((assigned_screen_id = ? AND candidate_screen_id = ?) OR (assigned_screen_id = ? AND candidate_screen_id = ?))`,
        st.projectId,
        obsId,
        assigned.id,
        candidate.id,
        candidate.id,
        assigned.id,
      );
      if (other) {
        this.db.prepare('DELETE FROM uncertain_pairs WHERE observation_id = ?').run(obsId);
        return false;
      }
    }
    const obs = one<Pick<RowOf<'observations'>, 'captured_at'>>(this.db, 'SELECT captured_at FROM observations WHERE id = ?', obsId)!;
    upsert(this.db, 'uncertain_pairs', {
      id: hashId('uncertainPair', st.projectId, obsId),
      project_id: st.projectId,
      observation_id: obsId,
      candidate_screen_id: candidate.id,
      assigned_screen_id: assigned.id,
      similarity: p.similarity,
      grey_zone_choice: p.grey_zone_choice,
      status: res ? (res.same ? 'resolved_same' : 'resolved_different') : 'open',
      resolution_correction_id: res?.correction_id ?? null,
      created_at: obs.captured_at,
      derivation_id: drvId,
    });
    return true;
  }

  /** Recompute counts, first/last seen and scroll coverage of screens from their members. */
  private refreshScreenStats(screenIds: string[], drvId: string): void {
    const q = this.db.prepare(
      `SELECT o.step_id, o.captured_at, o.scroll_json, o.description_json FROM screen_members m
         JOIN observations o ON o.id = m.observation_id WHERE m.screen_id = ?`,
    );
    const upd = this.db.prepare(
      `UPDATE screens SET visit_count=?, observation_count=?, first_seen_at=?, last_seen_at=?, regions_seen_json=?,
         has_unseen_scroll=?, derivation_id=? WHERE id=?`,
    );
    for (const id of new Set(screenIds)) {
      const rows = q.all(id) as Pick<RowOf<'observations'>, 'step_id' | 'captured_at' | 'scroll_json' | 'description_json'>[];
      const stepIds = new Set<string>();
      const bands = new Set<number>();
      let first: string | null = null;
      let last: string | null = null;
      let scrollable = false;
      let bottomSeen = false;
      for (const r of rows) {
        stepIds.add(r.step_id);
        if (!first || r.captured_at < first) first = r.captured_at;
        if (!last || r.captured_at > last) last = r.captured_at;
        const d = JSON.parse(r.description_json);
        const sc = JSON.parse(r.scroll_json);
        if (d.scrollable?.vertical) {
          scrollable = true;
          bands.add(Math.min(9, Math.floor((sc.vertical ?? 0) * 10)));
          if (d.more_content?.below === false) bottomSeen = true;
        }
      }
      upd.run(stepIds.size, rows.length, first, last, json([...bands].sort((a, b) => a - b)), scrollable && !bottomSeen ? 1 : 0, drvId, id);
    }
  }

  // ------------------------------------------------------------------------------------------- edges, transitions

  private screenOfObs(obsId: string): string | null {
    return one<{ screen_id: string }>(this.db, 'SELECT screen_id FROM screen_members WHERE observation_id = ?', obsId)?.screen_id ?? null;
  }

  /** Last assigned screen of a step's observations. */
  private lastScreenOfStep(observationIds: string[]): string | null {
    for (let i = observationIds.length - 1; i >= 0; i--) {
      const s = this.screenOfObs(observationIds[i]!);
      if (s) return s;
    }
    return null;
  }

  /** Re-derive the edges of these steps and the transitions they touch. */
  private refreshEdges(stepIds: string[], drvId: string): void {
    const touched = new Map<string, { project_id: string; from: string; action: string }>();
    const mark = (project_id: string, from: string, action: string) => touched.set(`${from}\u0000${action}`, { project_id, from, action });
    for (const sid of stepIds) {
      const old = one<RowOf<'step_edges'>>(this.db, 'SELECT * FROM step_edges WHERE step_id = ?', sid);
      if (old) {
        mark(old.project_id, old.from_screen_id, old.action);
        this.db.prepare('DELETE FROM step_edges WHERE step_id = ?').run(sid);
      }
      const r = one<RowOf<'steps'>>(this.db, 'SELECT * FROM steps WHERE id = ?', sid);
      if (!r || r.tool !== 'act') continue;
      const obsIds: string[] = JSON.parse(r.observation_ids_json);
      const screens = obsIds.map((o) => this.screenOfObs(o)).filter((s): s is string => !!s);
      if (screens.length === 0) continue;
      let from: string | null = null;
      const prevSteps = this.db.prepare('SELECT observation_ids_json FROM steps WHERE session_id = ? AND seq < ? ORDER BY seq DESC');
      for (const p of prevSteps.iterate(r.session_id, r.seq) as Iterable<Pick<RowOf<'steps'>, 'observation_ids_json'>>) {
        from = this.lastScreenOfStep(JSON.parse(p.observation_ids_json));
        if (from) break;
      }
      if (!from) continue;
      const substeps: Step['substeps'] = JSON.parse(r.substeps_json);
      const kinds = substeps.filter((s) => s.kind === 'action' && s.action_type).map((s) => ACTION_KIND[s.action_type!] ?? 'other');
      const path = dedupeConsecutive([from, ...screens]);
      const action = normaliseAction(r.instruction);
      const lastKind = /\bback\b/i.test(action) ? 'back' : (kinds.at(-1) ?? 'other');
      const replay = substeps.flatMap((s) => (s.kind === 'plan' && s.yaml_flow ? s.yaml_flow : []));
      upsert(this.db, 'step_edges', {
        step_id: sid,
        project_id: r.project_id,
        session_id: r.session_id,
        from_screen_id: from,
        to_screen_id: screens.at(-1)!,
        action,
        action_kind: lastKind,
        started_at: r.started_at,
        replay_json: json(replay),
        path_json: json({ screens: path, kinds }),
        derivation_id: drvId,
      });
      mark(r.project_id, from, action);
    }
    for (const t of touched.values()) this.refreshTransitions(t.project_id, t.from, t.action, drvId);
  }

  /** Transitions for (from, action) = aggregate of the step edges with that key. */
  private refreshTransitions(projectId: string, from: string, action: string, drvId: string): void {
    this.db.prepare('DELETE FROM transitions WHERE project_id = ? AND from_screen_id = ? AND action = ?').run(projectId, from, action);
    const edges = all<RowOf<'step_edges'>>(
      this.db,
      'SELECT * FROM step_edges WHERE project_id = ? AND from_screen_id = ? AND action = ? ORDER BY started_at, step_id',
      projectId,
      from,
      action,
    );
    const byTo = new Map<string, RowOf<'step_edges'>[]>();
    for (const e of edges) byTo.set(e.to_screen_id, [...(byTo.get(e.to_screen_id) ?? []), e]);
    const outcomes = byTo.size;
    for (const [to, es] of byTo) {
      const first = es[0]!;
      const last = es.at(-1)!;
      upsert(this.db, 'transitions', {
        id: hashId('transition', projectId, from, action, to),
        project_id: projectId,
        from_screen_id: from,
        to_screen_id: to,
        action,
        action_kind: last.action_kind,
        replay_json: last.replay_json,
        traversals: es.length,
        outcome_count: outcomes,
        nondeterministic: outcomes > 1 ? 1 : 0,
        first_step_id: first.step_id,
        last_step_id: last.step_id,
        last_seen_at: last.started_at,
        derivation_id: drvId,
      });
    }
  }

  // ------------------------------------------------------------------------------------------- flows

  private flowCandidates(
    projectId: string,
  ): { step_id: string; session_id: string; started_at: string; intent: string; screens: string[]; kinds: string[] }[] {
    return all<Pick<RowOf<'step_edges'>, 'step_id' | 'session_id' | 'started_at' | 'action' | 'path_json'>>(
      this.db,
      `SELECT e.step_id, e.session_id, e.started_at, e.action, e.path_json FROM step_edges e JOIN steps s ON s.id = e.step_id
        WHERE e.project_id = ? ORDER BY s.rowid`,
      projectId,
    )
      .map((r) => {
        const p = JSON.parse(r.path_json) as { screens: string[]; kinds: string[] };
        return {
          step_id: r.step_id,
          session_id: r.session_id,
          started_at: r.started_at,
          intent: r.action,
          screens: p.screens,
          kinds: p.kinds,
        };
      })
      .filter((c) => new Set(c.screens).size >= 2 && c.kinds.length >= 2);
  }

  /** Make sure intent texts (normalised act instructions) have cached vectors. Default: every act in the project. */
  private async ensureIntentVecs(projectId: string, texts?: string[]): Promise<void> {
    const intents = [
      ...new Set(
        texts ??
          all<{ instruction: string | null }>(
            this.db,
            "SELECT instruction FROM steps WHERE project_id = ? AND tool = 'act'",
            projectId,
          ).map((r) => normaliseAction(r.instruction)),
      ),
    ];
    const model = this.d.embedder.model;
    const missing = intents.filter((t) => !one(this.db, 'SELECT 1 FROM text_embeddings WHERE model = ? AND text = ?', model, t));
    if (missing.length === 0) return;
    const vecs = await this.d.embedder.embed(missing);
    this.db.transaction(() => {
      missing.forEach((t, i) => {
        upsert(this.db, 'text_embeddings', { model, text: t, embedding: vecToBlob(vecs[i]!) });
      });
    })();
  }

  private async refreshFlowsAsync(projectId: string, texts: string[]): Promise<void> {
    await this.ensureIntentVecs(projectId, texts);
    this.db.transaction(() => {
      const drv = this.currentDerivation(projectId);
      if (drv) this.recomputeFlows(projectId, drv.id);
    })();
  }

  /**
   * Flows = multi-action acts that cross at least two screens, grouped by screen sequence plus intent similarity
   * (decision M9). Recomputed per project from the step edges (cheap: only multi-screen acts qualify).
   */
  private recomputeFlows(projectId: string, drvId: string): void {
    const model = this.d.embedder.model;
    const threshold = this.d.embedderConfig().flow_intent_threshold;
    const vec = (t: string) => {
      const r = one<{ embedding: Buffer }>(this.db, 'SELECT embedding FROM text_embeddings WHERE model = ? AND text = ?', model, t);
      return r ? blobToVec(r.embedding) : null;
    };
    interface F {
      id: string;
      intent: string;
      vec: Float32Array;
      screens: string[];
      kinds: string[];
      times: number;
      last: string;
      sessions: string[];
    }
    const flows: F[] = [];
    for (const c of this.flowCandidates(projectId)) {
      const v = vec(c.intent);
      if (!v) continue;
      const sig = c.screens.join('>');
      const hit = flows.find((f) => f.screens.join('>') === sig && cos(f.vec, v) >= threshold);
      if (hit) {
        hit.times++;
        if (c.started_at > hit.last) hit.last = c.started_at;
        if (!hit.sessions.includes(c.session_id)) hit.sessions.push(c.session_id);
      } else {
        flows.push({
          id: hashId('flow', projectId, c.step_id),
          intent: c.intent,
          vec: v,
          screens: c.screens,
          kinds: c.kinds,
          times: 1,
          last: c.started_at,
          sessions: [c.session_id],
        });
      }
    }
    const existing = new Map(
      all<RowOf<'flows'>>(this.db, 'SELECT rowid, * FROM flows WHERE project_id = ?', projectId).map((r) => [r.id, r]),
    );
    const keep = new Set(flows.map((f) => f.id));
    for (const [id, r] of existing) {
      if (keep.has(id)) continue;
      this.db.prepare('DELETE FROM vec_flow_intents WHERE rowid = ?').run(BigInt(r.rowid));
      this.db.prepare('DELETE FROM flows WHERE id = ?').run(id);
    }
    for (const f of flows) {
      const prev = existing.get(f.id);
      const row = {
        project_id: projectId,
        intent: f.intent,
        screen_ids_json: json(f.screens),
        action_kinds_json: json(f.kinds),
        times_covered: f.times,
        last_covered_at: f.last,
        session_ids_json: json(f.sessions),
      };
      if (prev) {
        const changed = Object.entries(row).some(([k, v]) => prev[k as keyof typeof row] !== v);
        if (changed) {
          this.db
            .prepare(
              `UPDATE flows SET intent=@intent, screen_ids_json=@screen_ids_json, action_kinds_json=@action_kinds_json, times_covered=@times_covered,
                 last_covered_at=@last_covered_at, session_ids_json=@session_ids_json, derivation_id=@derivation_id WHERE id=@id`,
            )
            .run({ ...row, id: f.id, derivation_id: drvId });
        }
      } else {
        const res = this.db
          .prepare(
            `INSERT INTO flows (id, project_id, intent, screen_ids_json, action_kinds_json, times_covered, last_covered_at, session_ids_json, derivation_id)
             VALUES (@id, @project_id, @intent, @screen_ids_json, @action_kinds_json, @times_covered, @last_covered_at, @session_ids_json, @derivation_id)`,
          )
          .run({ ...row, id: f.id, derivation_id: drvId });
        this.db
          .prepare('INSERT INTO vec_flow_intents (rowid, project_id, embedding) VALUES (?, ?, ?)')
          .run(BigInt(res.lastInsertRowid), projectId, f.vec);
      }
    }
  }

  // ------------------------------------------------------------------------------------------- reads

  screens(projectId: string): Screen[] {
    return all<RowOf<'screens'>>(this.db, 'SELECT * FROM screens WHERE project_id = ? ORDER BY first_seen_at, id', projectId).map(
      screenFromRow,
    );
  }

  /** Canonical vectors per screen (for find_screen). */
  screenVectors(projectId: string): Map<string, Float32Array[]> {
    const st = this.state(projectId);
    const out = new Map<string, Float32Array[]>();
    for (const s of st.screens.values())
      out.set(
        s.id,
        s.canonicals.map((c) => st.vecs.get(c)).filter((v): v is Float32Array => !!v),
      );
    return out;
  }
}

function cos(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function normaliseAction(instruction: string | null): string {
  const s = (instruction ?? '').trim().replace(/\s+/g, ' ');
  return s.length > 0 ? s : 'act';
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** Order-independent key of a pair of screen ids. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** What the identity v3 cleanup did to one project. */
export interface IdentityCleanup {
  project_id: string;
  before: { screens: number; open_pairs: number };
  after: { screens: number; open_pairs: number };
  merged: number;
  /** Names of the old screens in each merge correction, survivor first. */
  groups: string[][];
}

function dedupeConsecutive(xs: string[]): string[] {
  return xs.filter((x, i) => i === 0 || xs[i - 1] !== x);
}

function pairFromRowStrict(r: RowOf<'uncertain_pairs'>): UncertainPair {
  return {
    id: r.id,
    project_id: r.project_id,
    observation_id: r.observation_id,
    candidate_screen_id: r.candidate_screen_id,
    assigned_screen_id: r.assigned_screen_id,
    similarity: r.similarity,
    grey_zone_choice: r.grey_zone_choice as UncertainPair['grey_zone_choice'],
    status: r.status as UncertainPair['status'],
    resolution_correction_id: r.resolution_correction_id,
    created_at: r.created_at,
    derivation_id: r.derivation_id,
  };
}

/**
 * A scrolled view stays the screen it was scrolled on (decision M6, spec §22): an observation captured scrolled
 * gets the session's previous observation as its route prediction, unless the agent predicted something. Derived
 * from raw data on every replay (not stored), so old data gets it on rebuild too. `decide` accepts it only when
 * area and overlay agree.
 */
function withScrollPrediction(hint: Hint | null, scroll: ScreenObservation['scroll'], prevObservationId: string | null): Hint | null {
  const scrolled = (scroll.vertical ?? 0) > 0 || (scroll.horizontal ?? 0) > 0;
  if (!scrolled || !prevObservationId || hint?.predicted_anchor_observation_id) return hint;
  return {
    predicted_anchor_observation_id: prevObservationId,
    grey_choice: hint?.grey_choice ?? null,
    grey_choice_anchor_observation_id: hint?.grey_choice_anchor_observation_id ?? null,
  };
}
