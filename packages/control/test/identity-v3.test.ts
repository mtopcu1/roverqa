// Identity v3: normalised areas and overlays, the screenshot layout signal, overlays keyed by their parent page.
import { projectKeyContext, type ScreenDescription, type ScreenObservation } from '@roverqa/shared';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { normalise, TableEmbedder } from '../src/embedder/index.js';
import { MapEngine } from '../src/map/engine.js';
import { visualSignature, visualSimilarity } from '../src/map/visual.js';
import { areaBucket, deriveCanonicalText, deriveIdentityKey, overlayBucket, overlaysMatch } from '../src/memory/identity.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** No project name: nothing in the area is the app's own name. */
const NO_APP = projectKeyContext(null);

// ------------------------------------------------------------------------------------------- synthetic screenshots

type Box = [x: number, y: number, w: number, h: number];
interface Page {
  boxes: Box[];
  /** Text-like stripes inside boxes: [x, y, w] lines 2 px high. */
  lines: [number, number, number][];
}

/** A 320×200 "screenshot": background, bordered boxes (panels, cards) and text lines; `dark` swaps the palette. */
function shot(page: Page, dark = false): Buffer {
  const W = 320;
  const H = 200;
  const png = new PNG({ width: W, height: H });
  const bg = dark ? 20 : 245;
  const panel = dark ? 40 : 255;
  const border = dark ? 90 : 200;
  const ink = dark ? 220 : 30;
  const set = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    png.data[i] = v;
    png.data[i + 1] = v;
    png.data[i + 2] = v;
    png.data[i + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, bg);
  for (const [bx, by, bw, bh] of page.boxes) {
    for (let y = by; y < by + bh; y++)
      for (let x = bx; x < bx + bw; x++) set(x, y, x === bx || y === by || x === bx + bw - 1 || y === by + bh - 1 ? border : panel);
  }
  for (const [lx, ly, lw] of page.lines) for (let y = ly; y < ly + 2; y++) for (let x = lx; x < lx + lw; x++) set(x, y, ink);
  return PNG.sync.write(png);
}

const chrome: Box[] = [
  [0, 0, 320, 20], // top bar
  [0, 20, 60, 180], // sidebar
];
const navLines: [number, number, number][] = [
  [8, 30, 30],
  [8, 42, 34],
  [8, 54, 28],
  [8, 66, 36],
];
/** A detail page: main card + side panel; `lines` = the record's description and comments. */
const detail = (comments: number, titleLen: number): Page => ({
  boxes: [...chrome, [70, 40, 160, 40 + comments * 12], [240, 40, 72, 70]],
  lines: [
    ...navLines,
    [70, 28, titleLen],
    ...Array.from({ length: 3 + comments }, (_, i) => [76, 48 + i * 10, 90 + ((i * 37) % 50)] as [number, number, number]),
    ...Array.from({ length: 5 }, (_, i) => [246, 48 + i * 12, 50] as [number, number, number]),
  ],
});
/** A list page: a table of rows across the main area. */
const list = (rows: number): Page => ({
  boxes: [...chrome, [70, 30, 240, 14], ...Array.from({ length: rows }, (_, i) => [70, 46 + i * 14, 240, 14] as Box)],
  lines: [...navLines, ...Array.from({ length: rows }, (_, i) => [76, 52 + i * 14, 120] as [number, number, number])],
});

describe('identity v3: normalised names', () => {
  it('area buckets: singular, synonyms', () => {
    expect(areaBucket('Tasks')).toBe(areaBucket('Task'));
    expect(areaBucket('Login')).toBe('sign in');
    expect(areaBucket('Sign In')).toBe('sign in');
    expect(areaBucket('authentication')).toBe('sign in');
    expect(areaBucket('Search Results')).toBe('search');
    expect(areaBucket('Activities')).toBe('activity');
    expect(areaBucket('Status')).toBe('status');
    expect(areaBucket('Members')).not.toBe(areaBucket('Projects'));
  });

  it('the app name inside a longer area is dropped ("Sign in to Acme" is the sign-in area)', () => {
    const d = { ...fixtures().observations[0]!.description, app_area: 'Acme', nav_selected: null, title: 'Sign in to Acme', overlay: null };
    expect(areaBucket(deriveIdentityKey(d, { appNames: ['Acme'] }).area)).toBe('sign in');
  });

  it('overlay names: user menu synonyms, verbs, noise words, one name inside the other', () => {
    expect(overlayBucket('Profile menu')).toBe('user menu');
    expect(overlayBucket('Account dropdown')).toBe('user menu');
    expect(overlayBucket('Create task')).toBe(overlayBucket('New task'));
    expect(overlayBucket('Remove member confirmation')).toBe('delete member');
    expect(overlaysMatch('menu', 'profile menu')).toBe(true);
    expect(overlaysMatch('keyboard shortcuts', 'Keyboard shortcut help')).toBe(true);
    expect(overlaysMatch('new task', 'edit task')).toBe(false);
    expect(overlaysMatch('new task', 'new label')).toBe(false);
    expect(overlaysMatch(null, null)).toBe(true);
    expect(overlaysMatch(null, 'menu')).toBe(false);
  });
});

describe('identity v3: screenshot layout signature', () => {
  it('same page with other data is close; another page is not; the theme does not matter', () => {
    const a = visualSignature(shot(detail(0, 120)))!;
    const b = visualSignature(shot(detail(3, 60)))!;
    const dark = visualSignature(shot(detail(1, 90), true))!;
    const other = visualSignature(shot(list(9)))!;
    expect(visualSimilarity(a, a)).toBeCloseTo(1, 6);
    expect(visualSimilarity(a, b)).toBeGreaterThan(0.7);
    expect(visualSimilarity(a, dark)).toBeGreaterThan(0.7);
    expect(visualSimilarity(a, other)).toBeLessThan(0.5);
  });

  it('undecodable or tiny images have no signature', () => {
    expect(visualSignature(Buffer.from('not a png'))).toBeNull();
    const tiny = new PNG({ width: 8, height: 8 });
    expect(visualSignature(PNG.sync.write(tiny))).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------- matcher

const DIMS = 384;
function vec(c: number, axis = 1): Float32Array {
  const v = new Float32Array(DIMS);
  v[0] = c;
  v[axis] = Math.sqrt(1 - c * c);
  return normalise(v);
}

function setup(opts: { images?: boolean; env?: ReturnType<typeof mapEnv>; shots?: Map<string, Buffer> } = {}) {
  const env = opts.env ?? mapEnv();
  if (!opts.env) seedParents(env);
  const table = new Map<string, Float32Array>();
  const images = opts.shots ?? new Map<string, Buffer>();
  const engine = new MapEngine({
    db: env.db,
    embedder: new TableEmbedder(table),
    clock: env.clock,
    bus: env.bus,
    embedderConfig: () => env.cfg,
    ...(opts.images === false ? {} : { readImage: (sha: string) => images.get(sha) ?? null }),
  });
  const base = fixtures().observations[0]!;
  let n = 0;
  const obs = (d: Partial<ScreenDescription>, v: Float32Array, png: Buffer): ScreenObservation => {
    n++;
    const description: ScreenDescription = {
      ...base.description,
      title: null,
      nav_selected: null,
      overlay: null,
      primary_controls: [],
      elements: [],
      ...d,
    };
    const key = deriveIdentityKey(description, NO_APP);
    const text = deriveCanonicalText(description, key);
    table.set(text, v);
    const sha = n.toString(16).padStart(64, '0');
    images.set(sha, png);
    return {
      ...base,
      id: `obs_v${n}`,
      session_id: 'ses_run1a1',
      step_id: `stp_v${n}`,
      captured_at: `2026-11-24T10:00:${String(n).padStart(2, '0')}.000Z`,
      image: { ...base.image, sha256: sha },
      description,
      identity_key: key,
      canonical_text: text,
    };
  };
  const screenNames = () => (env.db.prepare('SELECT name FROM screens ORDER BY rowid').all() as { name: string }[]).map((r) => r.name);
  return { env, engine, obs, screenNames, images };
}

const taskDetail = (title: string): Partial<ScreenDescription> => ({
  app_area: 'Tasks',
  screen_kind: 'detail',
  title,
  nav_selected: 'Tasks',
});

describe('identity v3: matching', () => {
  it('the same page with other data joins one screen by its layout, whatever the text says', async () => {
    const { engine, obs, screenNames } = setup();
    const a = await engine.ingestObservation(obs(taskDetail('Audit site navigation'), vec(1), shot(detail(0, 120))));
    // Another task: its title and comments pull the text far below the grey-zone floor (0.95), the layout stays.
    const b = await engine.ingestObservation(obs(taskDetail('Fix footer links'), vec(0.95, 2), shot(detail(3, 60))));
    // "Task" instead of "Tasks", and dark theme: still the same page.
    const c = await engine.ingestObservation(
      obs({ ...taskDetail('Cookie banner'), app_area: 'Task' }, vec(0.95, 3), shot(detail(1, 90), true)),
    );
    expect(b).toMatchObject({ outcome: 'matched', screen: { screen_id: a.screen!.screen_id } });
    expect(c).toMatchObject({ outcome: 'matched', screen: { screen_id: a.screen!.screen_id } });
    expect(screenNames()).toEqual(['Tasks › Detail']);
  });

  it('another page in the same area stays apart, even with a close text', async () => {
    const { engine, obs, screenNames } = setup();
    await engine.ingestObservation(obs(taskDetail('Audit site navigation'), vec(1), shot(detail(0, 120))));
    const l = await engine.ingestObservation(obs({ app_area: 'Tasks', screen_kind: 'list', title: 'Tasks' }, vec(0.99, 2), shot(list(9))));
    expect(l.outcome).toBe('new');
    expect(screenNames()).toEqual(['Tasks › Detail', 'Tasks › List']);
  });

  it('without screenshots the matcher works on text as before', async () => {
    const { engine, obs, screenNames } = setup({ images: false });
    await engine.ingestObservation(obs(taskDetail('Audit site navigation'), vec(1), shot(detail(0, 120))));
    const b = await engine.ingestObservation(obs(taskDetail('Fix footer links'), vec(0.95, 2), shot(detail(3, 60))));
    expect(b.outcome).toBe('new');
    expect(screenNames()).toEqual(['Tasks › Detail', 'Tasks › Detail (2)']);
  });

  it('sign-in under two names is one screen when the layout agrees (areas are a hint)', async () => {
    const { engine, obs, screenNames } = setup();
    const signin: Page = {
      boxes: [[110, 50, 100, 100]],
      lines: [
        [120, 60, 60],
        [120, 80, 80],
        [120, 100, 80],
        [120, 130, 40],
      ],
    };
    await engine.ingestObservation(obs({ app_area: 'Login', screen_kind: 'auth', title: 'Sign in' }, vec(1), shot(signin)));
    const b = await engine.ingestObservation(
      obs({ app_area: 'Sign In', screen_kind: 'auth', title: 'Sign in' }, vec(0.96, 2), shot(signin)),
    );
    expect(b.outcome).toBe('matched');
    expect(screenNames()).toEqual(['Login › Auth']);
  });

  it('an overlay belongs to its parent page: the kind beneath and the record title do not split it', async () => {
    const { engine, obs, screenNames } = setup();
    const menu = (kind: ScreenDescription['screen_kind'], name: string, title: string, v: Float32Array, comments: number) =>
      obs({ ...taskDetail(title), screen_kind: kind, overlay: name }, v, shot(detail(comments, 80)));
    const a = await engine.ingestObservation(menu('detail', 'Profile menu', 'Audit site navigation', vec(1), 0));
    const b = await engine.ingestObservation(menu('dialog', 'menu', 'Fix footer links', vec(0.95, 2), 2));
    expect(b).toMatchObject({ outcome: 'matched', screen: { screen_id: a.screen!.screen_id } });
    // Another overlay over the same page is another screen, however alike the screenshots are.
    const c = await engine.ingestObservation(menu('detail', 'Keyboard shortcuts', 'Audit site navigation', vec(0.99, 3), 0));
    expect(c.outcome).toBe('new');
    expect(screenNames()).toEqual(['Tasks › Detail › profile menu', 'Tasks › Detail › keyboard shortcuts']);
  });

  it('signatures are cached per observation, and a rebuild equals the incremental path', async () => {
    const { env, engine, obs } = setup();
    await engine.ingestObservation(obs(taskDetail('Audit site navigation'), vec(1), shot(detail(0, 120))));
    await engine.ingestObservation(obs(taskDetail('Fix footer links'), vec(0.95, 2), shot(detail(3, 60))));
    await engine.ingestObservation(obs({ app_area: 'Tasks', screen_kind: 'list', title: 'Tasks' }, vec(0.99, 2), shot(list(9))));
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM observation_visuals WHERE signature IS NOT NULL').get()).toEqual({ n: 3 });
    const before = env.db.prepare('SELECT observation_id, screen_id, method FROM screen_members ORDER BY observation_id').all();
    await engine.rebuild(fixtures().project.id);
    expect(env.db.prepare('SELECT observation_id, screen_id, method FROM screen_members ORDER BY observation_id').all()).toEqual(before);
  });
});

describe('identity v3: cleanup of an existing map', () => {
  /** An old map: built without screenshots (text only), so every task page is its own screen. */
  async function oldMap() {
    const old = setup({ images: false });
    const pages = [
      old.obs(taskDetail('Audit site navigation'), vec(1), shot(detail(0, 120))),
      old.obs(taskDetail('Fix footer links'), vec(0.95, 2), shot(detail(3, 60))),
      old.obs({ ...taskDetail('Cookie banner'), app_area: 'Task' }, vec(0.95, 3), shot(detail(1, 90), true)),
      old.obs({ app_area: 'Tasks', screen_kind: 'list', title: 'Tasks' }, vec(0.5, 4), shot(list(9))),
    ];
    for (const o of pages) await old.engine.ingestObservation(o);
    expect(old.screenNames()).toEqual(['Tasks › Detail', 'Tasks › Detail (2)', 'Task › Detail', 'Tasks › List']);
    return old;
  }

  it('merges the duplicates once, as undoable corrections that hold under a text-only replay', async () => {
    const old = await oldMap();
    // The upgraded control: same data (stored vectors), screenshots available.
    const up = setup({ env: old.env, shots: old.images });
    const r = await up.engine.mergeIdentityDuplicates();
    expect(r).toEqual([
      {
        project_id: fixtures().project.id,
        before: { screens: 4, open_pairs: 0 },
        after: { screens: 2, open_pairs: 0 },
        merged: 1,
        groups: [['Tasks › Detail', 'Tasks › Detail (2)', 'Task › Detail']],
      },
    ]);
    expect(old.env.db.prepare('SELECT kind, created_by FROM corrections').all()).toEqual([
      { kind: 'merge', created_by: 'system:identity-v3' },
    ]);
    // Once per project.
    expect(await up.engine.mergeIdentityDuplicates()).toEqual([]);
    // An older matcher (layout signal off) replays the corrections: the merge holds.
    old.env.cfg.visual_match_threshold = 1;
    await up.engine.rebuild(fixtures().project.id);
    expect(up.screenNames()).toEqual(['Tasks › Detail', 'Tasks › List']);
  });

  it('never merges screens a user split apart', async () => {
    const old = await oldMap();
    const anchors = (old.env.db.prepare('SELECT canonical_observation_id AS o FROM screens ORDER BY rowid').all() as { o: string }[]).map(
      (r) => r.o,
    );
    // The user merged the three task pages, then split the second one out again.
    await old.engine.createCorrection(
      fixtures().project.id,
      { kind: 'merge', anchor_observation_ids: anchors.slice(0, 3), name: null, screen_ids_at_time: [] },
      'user',
    );
    old.env.clock.advance(1000);
    await old.engine.createCorrection(
      fixtures().project.id,
      { kind: 'split', groups: [[anchors[0]!, anchors[2]!], [anchors[1]!]], names: null, screen_id_at_time: 'scr_x' },
      'user',
    );
    const up = setup({ env: old.env, shots: old.images });
    const r = await up.engine.mergeIdentityDuplicates();
    expect(r[0]).toMatchObject({ before: { screens: 3 }, after: { screens: 3 }, merged: 0 });
  });
});
