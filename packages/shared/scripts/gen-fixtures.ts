// Generates the synthetic "TaskBoard" sample dataset under fixtures/taskboard/ plus placeholder PNGs under
// fixtures/blobs/. Everything is made up: a generic demo app, deterministic (seeded PRNG, fixed clock), so re-running
// produces identical files. Run: pnpm --filter @roverqa/shared gen:fixtures
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type {
  AccountLimitSample,
  Agent,
  AgentSession,
  Claim,
  Derivation,
  Finding,
  FixtureBundle,
  Flow,
  ImageRef,
  Job,
  MapCorrection,
  Persona,
  ProjectConfig,
  ReproAnalysis,
  ReproHypothesis,
  ReproStep,
  Run,
  Screen,
  ScreenDescription,
  ScreenMember,
  ScreenObservation,
  Step,
  SubStep,
  Transition,
  UncertainPair,
  UsageRecord,
} from '../src/index.js';
import { FixtureBundle as FixtureBundleSchema, FixtureFiles, HostFixtureFiles, SettingsFixtureFiles } from '../src/index.js';
import { C, Canvas } from './placeholder-png.js';

const ROOT = fileURLToPath(new URL('../fixtures/', import.meta.url));
const OUT = `${ROOT}taskboard/`;
const BLOBS = `${ROOT}blobs/`;

// ------------------------------------------------------------------ helpers

let seed = 20261124;
function rnd(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => Math.round(a + rnd() * (b - a));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const iso = (ms: number) => new Date(ms).toISOString();
const pad = (n: number, w = 3) => String(n).padStart(w, '0');
const norm = (s: string | null) => (s == null ? 'none' : s.toLowerCase().trim());

// ------------------------------------------------------------------ the sample app

type Kind = ScreenDescription['screen_kind'];
interface ScreenDef {
  key: string;
  name: string;
  area: string;
  kind: Kind;
  title: string;
  nav: string | null;
  overlay: string | null;
  regions: string[];
  controls: string[];
  scrollV?: boolean;
}

const NAV = ['Board', 'Tasks', 'Projects', 'Members', 'Settings'];
const SCREENS: ScreenDef[] = [
  {
    key: 'signin',
    name: 'Sign in',
    area: 'sign in',
    kind: 'auth',
    title: 'Sign in to TaskBoard',
    nav: null,
    overlay: null,
    regions: ['header', 'center card'],
    controls: ['Sign in', 'Forgot password'],
  },
  {
    key: 'board',
    name: 'Board',
    area: 'board',
    kind: 'dashboard',
    title: 'Board',
    nav: 'Board',
    overlay: null,
    regions: ['header', 'left sidebar', 'column todo', 'column doing', 'column done'],
    controls: ['New task', 'Filter'],
  },
  {
    key: 'tasks',
    name: 'Tasks › List',
    area: 'tasks',
    kind: 'list',
    title: 'Tasks',
    nav: 'Tasks',
    overlay: null,
    regions: ['header', 'left sidebar', 'filter bar', 'main list'],
    controls: ['New task', 'Filter', 'Sort'],
    scrollV: true,
  },
  {
    key: 'task_detail',
    name: 'Tasks › Detail',
    area: 'tasks',
    kind: 'detail',
    title: 'Task',
    nav: 'Tasks',
    overlay: null,
    regions: ['header', 'left sidebar', 'detail pane', 'comments'],
    controls: ['Edit', 'Delete', 'Back'],
  },
  {
    key: 'task_new',
    name: 'Tasks › New task dialog',
    area: 'tasks',
    kind: 'dialog',
    title: 'New task',
    nav: 'Tasks',
    overlay: 'new task',
    regions: ['dialog'],
    controls: ['Save', 'Cancel'],
  },
  {
    key: 'task_edit',
    name: 'Tasks › Edit task dialog',
    area: 'tasks',
    kind: 'dialog',
    title: 'Edit task',
    nav: 'Tasks',
    overlay: 'edit task',
    regions: ['dialog'],
    controls: ['Save', 'Cancel'],
  },
  {
    key: 'task_delete',
    name: 'Tasks › Delete confirmation',
    area: 'tasks',
    kind: 'dialog',
    title: 'Delete task?',
    nav: 'Tasks',
    overlay: 'delete task',
    regions: ['dialog'],
    controls: ['Delete', 'Cancel'],
  },
  {
    key: 'tasks_empty',
    name: 'Tasks › No results',
    area: 'tasks',
    kind: 'empty-state',
    title: 'Tasks',
    nav: 'Tasks',
    overlay: null,
    regions: ['header', 'left sidebar', 'filter bar', 'empty message'],
    controls: ['Clear filters'],
  },
  {
    key: 'projects',
    name: 'Projects › List',
    area: 'projects',
    kind: 'list',
    title: 'Projects',
    nav: 'Projects',
    overlay: null,
    regions: ['header', 'left sidebar', 'main list'],
    controls: ['New project'],
    scrollV: true,
  },
  {
    key: 'project_detail',
    name: 'Projects › Detail',
    area: 'projects',
    kind: 'detail',
    title: 'Project',
    nav: 'Projects',
    overlay: null,
    regions: ['header', 'left sidebar', 'detail pane', 'task list'],
    controls: ['Back', 'Archive'],
  },
  {
    key: 'members',
    name: 'Members › List',
    area: 'members',
    kind: 'list',
    title: 'Members',
    nav: 'Members',
    overlay: null,
    regions: ['header', 'left sidebar', 'main list'],
    controls: ['Invite'],
  },
  {
    key: 'member_invite',
    name: 'Members › Invite dialog',
    area: 'members',
    kind: 'dialog',
    title: 'Invite member',
    nav: 'Members',
    overlay: 'invite member',
    regions: ['dialog'],
    controls: ['Send', 'Cancel'],
  },
  {
    key: 'search',
    name: 'Search results',
    area: 'search',
    kind: 'list',
    title: 'Search results',
    nav: null,
    overlay: null,
    regions: ['header', 'left sidebar', 'main list'],
    controls: ['Back'],
  },
  {
    key: 'settings_profile',
    name: 'Settings › Profile',
    area: 'settings',
    kind: 'settings',
    title: 'Profile',
    nav: 'Settings',
    overlay: null,
    regions: ['header', 'left sidebar', 'tabs', 'form'],
    controls: ['Profile', 'Labels', 'Save'],
  },
  {
    key: 'settings_labels',
    name: 'Settings › Labels',
    area: 'settings',
    kind: 'settings',
    title: 'Labels',
    nav: 'Settings',
    overlay: null,
    regions: ['header', 'left sidebar', 'tabs', 'label list'],
    controls: ['Profile', 'Labels', 'Add label'],
  },
];
const S = new Map(SCREENS.map((s) => [s.key, s]));

interface Atomic {
  type: 'Tap' | 'Input' | 'KeyboardPress' | 'Scroll';
  target: string;
  text?: string;
  key?: string;
}
interface Edge {
  key: string;
  from: string;
  to: string;
  instruction: string;
  kind: Transition['action_kind'];
  atoms: Atomic[];
  /** Screen variant shown after this edge (e.g. a validation error). */
  variant?: string;
}

const tap = (target: string): Atomic => ({ type: 'Tap', target });
const EDGES: Edge[] = [
  {
    key: 'signin:submit',
    from: 'signin',
    to: 'board',
    instruction: 'sign in with email {{cred:demo-user.email}} and password {{cred:demo-user.password}}',
    kind: 'input',
    atoms: [
      { type: 'Input', target: 'the Email field', text: '{{cred:demo-user.email}}' },
      { type: 'Input', target: 'the Password field', text: '{{cred:demo-user.password}}' },
      tap('the Sign in button'),
    ],
  },
  {
    key: 'board:tasks',
    from: 'board',
    to: 'tasks',
    instruction: 'click Tasks in the sidebar',
    kind: 'tap',
    atoms: [tap('Tasks in the left sidebar')],
  },
  { key: 'board:new', from: 'board', to: 'task_new', instruction: 'click New task', kind: 'tap', atoms: [tap('the New task button')] },
  {
    key: 'board:projects',
    from: 'board',
    to: 'projects',
    instruction: 'open Projects',
    kind: 'tap',
    atoms: [tap('Projects in the left sidebar')],
  },
  {
    key: 'board:members',
    from: 'board',
    to: 'members',
    instruction: 'open Members',
    kind: 'tap',
    atoms: [tap('Members in the left sidebar')],
  },
  {
    key: 'board:settings',
    from: 'board',
    to: 'settings_profile',
    instruction: 'open Settings',
    kind: 'tap',
    atoms: [tap('Settings in the left sidebar')],
  },
  {
    key: 'board:search',
    from: 'board',
    to: 'search',
    instruction: 'type "report" into the search box and press Enter',
    kind: 'input',
    atoms: [
      { type: 'Input', target: 'the search box in the header', text: 'report' },
      { type: 'KeyboardPress', target: 'the search box in the header', key: 'Enter' },
    ],
  },
  {
    key: 'tasks:open',
    from: 'tasks',
    to: 'task_detail',
    instruction: 'open the first task in the list',
    kind: 'tap',
    atoms: [tap('the first row of the task list')],
  },
  { key: 'tasks:new', from: 'tasks', to: 'task_new', instruction: 'click New task', kind: 'tap', atoms: [tap('the New task button')] },
  {
    key: 'tasks:filter_urgent',
    from: 'tasks',
    to: 'tasks_empty',
    instruction: 'filter the task list by label "urgent"',
    kind: 'tap',
    atoms: [tap('the Filter button'), tap('the "urgent" label option')],
  },
  {
    key: 'tasks:board',
    from: 'tasks',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
  {
    key: 'empty:clear',
    from: 'tasks_empty',
    to: 'tasks',
    instruction: 'click Clear filters',
    kind: 'tap',
    atoms: [tap('the Clear filters button')],
  },
  { key: 'detail:edit', from: 'task_detail', to: 'task_edit', instruction: 'click Edit', kind: 'tap', atoms: [tap('the Edit button')] },
  {
    key: 'detail:delete',
    from: 'task_detail',
    to: 'task_delete',
    instruction: 'click Delete',
    kind: 'tap',
    atoms: [tap('the Delete button')],
  },
  { key: 'detail:back', from: 'task_detail', to: 'tasks', instruction: 'click Back', kind: 'back', atoms: [tap('the Back button')] },
  {
    key: 'new:save',
    from: 'task_new',
    to: 'tasks',
    instruction: 'type "Write release notes" into Title and click Save',
    kind: 'input',
    atoms: [{ type: 'Input', target: 'the Title field', text: 'Write release notes' }, tap('the Save button')],
  },
  {
    key: 'new:save_empty',
    from: 'task_new',
    to: 'task_new',
    instruction: 'click Save with an empty title',
    kind: 'tap',
    atoms: [tap('the Save button')],
    variant: 'task_new_err',
  },
  { key: 'new:cancel', from: 'task_new', to: 'tasks', instruction: 'click Cancel', kind: 'tap', atoms: [tap('the Cancel button')] },
  {
    key: 'edit:save',
    from: 'task_edit',
    to: 'task_detail',
    instruction: 'change the title to "Write release notes v2" and click Save',
    kind: 'input',
    atoms: [{ type: 'Input', target: 'the Title field', text: 'Write release notes v2' }, tap('the Save button')],
  },
  {
    key: 'delete:confirm',
    from: 'task_delete',
    to: 'tasks',
    instruction: 'click Delete to confirm',
    kind: 'tap',
    atoms: [tap('the Delete button in the dialog')],
  },
  {
    key: 'delete:cancel',
    from: 'task_delete',
    to: 'task_detail',
    instruction: 'click Cancel',
    kind: 'tap',
    atoms: [tap('the Cancel button in the dialog')],
  },
  {
    key: 'projects:open',
    from: 'projects',
    to: 'project_detail',
    instruction: 'open the first project',
    kind: 'tap',
    atoms: [tap('the first row of the project list')],
  },
  {
    key: 'projects:board',
    from: 'projects',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
  { key: 'project:back', from: 'project_detail', to: 'projects', instruction: 'click Back', kind: 'back', atoms: [tap('the Back button')] },
  {
    key: 'members:invite',
    from: 'members',
    to: 'member_invite',
    instruction: 'click Invite',
    kind: 'tap',
    atoms: [tap('the Invite button')],
  },
  {
    key: 'members:board',
    from: 'members',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
  {
    key: 'invite:send',
    from: 'member_invite',
    to: 'members',
    instruction: 'type "not-an-email" into Email and click Send',
    kind: 'input',
    atoms: [{ type: 'Input', target: 'the Email field', text: 'not-an-email' }, tap('the Send button')],
  },
  {
    key: 'invite:cancel',
    from: 'member_invite',
    to: 'members',
    instruction: 'click Cancel',
    kind: 'tap',
    atoms: [tap('the Cancel button')],
  },
  {
    key: 'search:open',
    from: 'search',
    to: 'task_detail',
    instruction: 'open the first result',
    kind: 'tap',
    atoms: [tap('the first search result')],
  },
  {
    key: 'search:board',
    from: 'search',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
  {
    key: 'profile:labels',
    from: 'settings_profile',
    to: 'settings_labels',
    instruction: 'click the Labels tab',
    kind: 'tap',
    atoms: [tap('the Labels tab')],
  },
  {
    key: 'labels:profile',
    from: 'settings_labels',
    to: 'settings_profile',
    instruction: 'click the Profile tab',
    kind: 'tap',
    atoms: [tap('the Profile tab')],
  },
  {
    key: 'profile:board',
    from: 'settings_profile',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
  {
    key: 'labels:board',
    from: 'settings_labels',
    to: 'board',
    instruction: 'click Board in the sidebar',
    kind: 'tap',
    atoms: [tap('Board in the left sidebar')],
  },
];
const E = new Map(EDGES.map((e) => [e.key, e]));

/** BFS: edge keys from `from` to the start of `edgeKey`, then the edge itself. */
function routeTo(from: string, edgeKey: string): Edge[] {
  const target = E.get(edgeKey) as Edge;
  const prev = new Map<string, Edge | null>([[from, null]]);
  const q = [from];
  while (q.length) {
    const cur = q.shift() as string;
    if (cur === target.from) break;
    for (const e of EDGES.filter((x) => x.from === cur && x.key !== 'new:save_empty')) {
      if (!prev.has(e.to)) {
        prev.set(e.to, e);
        q.push(e.to);
      }
    }
  }
  const path: Edge[] = [];
  let cur = target.from;
  while (cur !== from) {
    const e = prev.get(cur);
    if (!e) throw new Error(`no route ${from} → ${target.from}`);
    path.unshift(e);
    cur = e.from;
  }
  return [...path, target];
}

// ------------------------------------------------------------------ images

const images = new Map<string, ImageRef>();
const canvases = new Map<string, Canvas>();

function drawScreen(def: ScreenDef, variant?: string): Canvas {
  const cv = new Canvas(1280, 720, C.bg);
  cv.rect(0, 0, 1280, 56, C.header);
  cv.text(24, 16, 'TASKBOARD', C.white, 5);
  cv.text(1060, 690, 'SAMPLE PLACEHOLDER', C.muted, 2);
  if (def.key === 'signin') {
    cv.rect(440, 170, 400, 380, C.panel);
    cv.outline(440, 170, 400, 380, C.line);
    cv.text(470, 200, 'SIGN IN', C.text, 5);
    for (const [i, label] of ['EMAIL', 'PASSWORD'].entries()) {
      cv.text(470, 270 + i * 80, label, C.muted, 2);
      cv.outline(470, 290 + i * 80, 340, 40, C.line);
    }
    cv.rect(470, 460, 340, 48, C.accent);
    cv.text(590, 476, 'SIGN IN', C.white, 3);
    return cv;
  }
  cv.rect(1000, 12, 240, 32, C.panel);
  cv.text(1012, 22, 'SEARCH', C.muted, 2);
  cv.rect(0, 56, 220, 664, C.sidebar);
  for (const [i, item] of NAV.entries()) {
    const y = 80 + i * 52;
    if (def.nav === item) cv.rect(12, y - 10, 196, 40, C.navSel);
    cv.text(28, y, item, def.nav === item ? C.white : C.text, 3);
  }
  cv.text(250, 80, def.title, C.text, 5);
  const main = { x: 250, y: 130, w: 1000, h: 540 };
  switch (def.kind) {
    case 'dashboard':
      for (const [i, col] of ['TO DO', 'DOING', 'DONE'].entries()) {
        const x = main.x + i * 335;
        cv.rect(x, main.y, 320, 540, C.panel);
        cv.text(x + 16, main.y + 14, col, C.muted, 3);
        for (let k = 0; k < 4 - i; k++) cv.rect(x + 16, main.y + 50 + k * 90, 288, 74, C.sidebar);
      }
      cv.rect(1100, 70, 150, 40, C.accent);
      cv.text(1114, 82, 'NEW TASK', C.white, 3);
      break;
    case 'list':
    case 'empty-state': {
      cv.rect(main.x, main.y, main.w, 44, C.panel);
      cv.text(main.x + 14, main.y + 14, def.key === 'tasks_empty' ? 'FILTER: URGENT' : 'FILTER', C.muted, 2);
      if (def.kind === 'empty-state') {
        cv.rect(main.x, main.y + 60, main.w, 480, C.panel);
        cv.text(main.x + 330, main.y + 270, 'NO TASKS MATCH', C.muted, 5);
        cv.rect(main.x + 420, main.y + 330, 160, 40, C.accent);
        cv.text(main.x + 432, main.y + 342, 'CLEAR FILTERS', C.white, 2);
      } else {
        for (let r = 0; r < 8; r++) {
          const y = main.y + 60 + r * 60;
          cv.rect(main.x, y, main.w, 52, C.panel);
          cv.rect(main.x + 16, y + 18, 220 + ((r * 97) % 300), 14, C.line);
        }
      }
      break;
    }
    case 'detail':
      cv.rect(main.x, main.y, 640, 540, C.panel);
      for (let r = 0; r < 6; r++) cv.rect(main.x + 20, main.y + 30 + r * 40, 400 + ((r * 53) % 180), 14, C.line);
      cv.rect(main.x + 660, main.y, 340, 540, C.panel);
      cv.text(main.x + 676, main.y + 16, 'COMMENTS', C.muted, 3);
      for (const [i, b] of ['BACK', 'EDIT', 'DELETE'].entries()) {
        cv.rect(860 + i * 130, 70, 120, 40, b === 'DELETE' ? C.danger : C.accent);
        cv.text(876 + i * 130, 82, b, C.white, 3);
      }
      break;
    case 'settings':
      for (const [i, tab] of ['PROFILE', 'LABELS'].entries()) {
        const sel = def.title.toUpperCase() === tab;
        cv.rect(main.x + i * 160, main.y, 150, 40, sel ? C.accent : C.panel);
        cv.text(main.x + 16 + i * 160, main.y + 12, tab, sel ? C.white : C.text, 3);
      }
      cv.rect(main.x, main.y + 56, main.w, 484, C.panel);
      for (let r = 0; r < 5; r++) cv.outline(main.x + 20, main.y + 80 + r * 70, 460, 40, C.line);
      break;
    default:
      break;
  }
  if (def.overlay) {
    // Dialogs sit over the list they were opened from.
    const under = def.area === 'members' ? 'members' : 'tasks';
    const base = drawScreen(S.get(under) as ScreenDef);
    cv.png.data.set(base.png.data);
    cv.rect(0, 0, 1280, 720, C.dim, 0.55);
    cv.rect(360, 160, 560, 380, C.panel);
    cv.text(390, 186, def.title, C.text, 4);
    for (let r = 0; r < 2; r++) cv.outline(390, 250 + r * 80, 500, 44, C.line);
    if (variant === 'task_new_err') cv.text(392, 302, '{TITLE} IS REQUIRED', C.danger, 3);
    const btns = def.controls;
    for (const [i, b] of btns.entries()) {
      cv.rect(700 - i * 150, 470, 140, 44, i === 0 ? (b === 'Delete' ? C.danger : C.accent) : C.sidebar);
      cv.text(716 - i * 150, 484, b, i === 0 ? C.white : C.text, 3);
    }
  }
  return cv;
}

function storeImage(key: string, cv: Canvas, cropOf?: { key: string; rect: { left: number; top: number; width: number; height: number } }) {
  const buf = cv.toBuffer();
  const h = sha(buf);
  writeFileSync(`${BLOBS}${h}.png`, buf);
  const ref: ImageRef = { sha256: h, mime: 'image/png', width: cv.width, height: cv.height, masked: false };
  if (cropOf) ref.crop_of = { sha256: (images.get(cropOf.key) as ImageRef).sha256, rect: cropOf.rect };
  images.set(key, ref);
  canvases.set(key, cv);
  return ref;
}

// ------------------------------------------------------------------ ids and constants

const PROJECT = 'prj_taskboard';
const BUILD_A = 'demo-1.4.0';
const BUILD_B = 'demo-1.5.0';
const BRAIN_MODEL = 'claude-sonnet-5-5';
const VISION_MODEL = 'qwen3-vl-8b-instruct';
const VEP = 'vep_localgpu';
const screenId = (key: string) => `scr_${key.replace(/_/g, '')}`;

const personas: Persona[] = [
  {
    id: 'per_explorer',
    name: 'Curious first-time user',
    system_prompt:
      'You are a curious first-time user of this app. Explore everything, try the obvious things a new user would try, and report anything that looks broken.',
    viewport: { width: 1280, height: 720, device_scale_factor: 1 },
    hints: ['Reads every label', 'Opens menus just to see', 'Fills forms with everyday values'],
    act_granularity: 'coarse',
    locale: 'en-US',
    timezone: 'UTC',
    brain_model: null,
    avatar: 'student',
    tagline: 'First visit',
  },
  {
    id: 'per_breaker',
    name: 'Adversarial tester',
    system_prompt:
      'You try to break things: empty inputs, very long text, odd characters, double submits, back and forward at bad moments. One action at a time.',
    viewport: { width: 1280, height: 720, device_scale_factor: 1 },
    hints: ['Double submits', 'Pastes very long text', 'Empty forms', 'Back at bad moments'],
    act_granularity: 'fine',
    locale: 'en-US',
    timezone: 'UTC',
    brain_model: null,
    avatar: 'saboteur',
    tagline: 'Tries to break things',
  },
  {
    id: 'per_bigscreen',
    name: 'Large-monitor user',
    system_prompt: 'You use the app on a large monitor. Explore normally and watch for layout problems at this size.',
    viewport: { width: 1920, height: 1080, device_scale_factor: 1 },
    hints: ['Wide windows', 'Many columns at once'],
    act_granularity: 'coarse',
    locale: 'en-GB',
    timezone: 'Europe/London',
    brain_model: null,
    avatar: null,
    tagline: 'Large monitor',
  },
];

// ------------------------------------------------------------------ generation state

const steps: Step[] = [];
const observations: ScreenObservation[] = [];
const members: ScreenMember[] = [];
const usage: UsageRecord[] = [];
const sessions: AgentSession[] = [];
const jobs: Job[] = [];
const runs: Run[] = [];
const seenScreens = new Map<string, number>(); // key → visits
const firstSeen = new Map<string, string>();
const lastSeen = new Map<string, string>();
const knownEdges = new Set<string>();
const transitionsAgg = new Map<
  string,
  { edge: Edge; fromKey: string; toKey: string; n: number; first: string; last: string; at: string }
>();
const scrollSeen = new Map<string, Set<number>>();
const sessionScreenSeqs = new Map<string, string[]>();
let usageN = 0;
let obsN = 0;
const DRV = 'drv_taskboard0007';

interface SessionCtx {
  id: string;
  jobId: string;
  runId: string | null;
  personaId: string;
  agentId: string;
  build: string;
  t: number;
  seq: number;
  screen: string;
  lastImage: ImageRef | null;
  lastObs: ScreenObservation | null;
  repro: boolean;
}

function addUsage(
  ctx: SessionCtx,
  stepId: string,
  at: number,
  u: Partial<UsageRecord> & Pick<UsageRecord, 'source' | 'purpose' | 'model'>,
) {
  usage.push({
    id: `usg_tb${pad(++usageN, 5)}`,
    project_id: PROJECT,
    at: iso(at),
    agent_id: ctx.agentId,
    job_id: ctx.jobId,
    session_id: ctx.id,
    persona_id: ctx.personaId,
    step_id: stepId,
    vision_endpoint_id: u.source === 'vision' ? VEP : null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    image_count: 0,
    duration_ms: 0,
    cost_usd: null,
    ...u,
  });
}

function describe(def: ScreenDef, variant?: string, scrolledV = 0): ScreenDescription {
  return {
    app_area: def.area,
    screen_kind: def.kind,
    title: def.title,
    nav_selected: def.nav,
    overlay: def.overlay,
    regions: def.regions,
    primary_controls: def.controls,
    anomalies: variant === 'task_new_err' ? ['raw placeholder "{title} is required" under the Title field'] : [],
    scrollable: { vertical: !!def.scrollV, horizontal: false },
    more_content: { below: !!def.scrollV && scrolledV < 1, right: false },
    elements: def.controls.map((label) => ({
      label,
      type: 'button' as const,
      region: def.regions[0] ?? null,
      confidence: 'high' as const,
      occluded: false,
    })),
    counters: def.kind === 'list' ? ['Showing 1-10 of 24'] : [],
    occlusions: [],
  };
}

function canonical(d: ScreenDescription): string {
  return [
    `area: ${norm(d.app_area)}`,
    `kind: ${d.screen_kind}`,
    `title: ${norm(d.title)}`,
    `nav: ${norm(d.nav_selected)}`,
    `overlay: ${norm(d.overlay)}`,
    `regions: ${d.regions.map(norm).join(', ')}`,
  ].join('; ');
}

/** Create an observation of `key` and its derived membership. */
function observe(
  ctx: SessionCtx,
  stepId: string,
  key: string,
  at: number,
  source: ScreenObservation['source'],
  opts: { substep?: number; variant?: string; scroll?: number; reuse?: ScreenObservation } = {},
): { obs: ScreenObservation; isNew: boolean; method: ScreenMember['method']; sim: number | null } {
  const def = S.get(key) as ScreenDef;
  const imgKey = opts.variant ?? key;
  const image = images.get(imgKey) as ImageRef;
  const desc = opts.reuse ? opts.reuse.description : describe(def, opts.variant, opts.scroll ?? 0);
  const obs: ScreenObservation = {
    id: `obs_tb${pad(++obsN, 4)}`,
    project_id: PROJECT,
    session_id: ctx.id,
    step_id: stepId,
    source,
    substep_index: opts.substep ?? null,
    captured_at: iso(at),
    image,
    phash: sha(`phash:${imgKey}`).slice(0, 16),
    description_from: opts.reuse ? opts.reuse.id : null,
    description: desc,
    identity_key: { area: norm(def.area), kind: def.kind, overlay: def.overlay ? norm(def.overlay) : null },
    canonical_text: canonical(desc),
    embedding: { table: 'vec_observations', rowid: obsN, model: 'Xenova/multilingual-e5-small', dims: 384 },
    scroll: { vertical: def.scrollV ? (opts.scroll ?? 0) : null, horizontal: null },
    build_id: ctx.build,
  };
  observations.push(obs);
  const visits = seenScreens.get(key) ?? 0;
  const isNew = visits === 0;
  seenScreens.set(key, visits + 1);
  if (!firstSeen.has(key)) firstSeen.set(key, obs.captured_at);
  lastSeen.set(key, obs.captured_at);
  if (def.scrollV) {
    const band = Math.min(9, Math.floor((opts.scroll ?? 0) * 10));
    const set = scrollSeen.get(key) ?? new Set<number>();
    set.add(band);
    scrollSeen.set(key, set);
  }
  const edgeKnown = knownEdges.has(`${ctx.screen}->${key}`);
  const method: ScreenMember['method'] = isNew
    ? 'new'
    : opts.reuse
      ? 'exact_key'
      : edgeKnown
        ? 'route_prediction'
        : pick(['exact_key', 'embedding', 'embedding'] as const);
  const sim = method === 'new' ? null : method === 'embedding' ? 0.985 + rnd() * 0.014 : 1;
  members.push({
    observation_id: obs.id,
    screen_id: screenId(key),
    method,
    similarity: sim === null ? null : Math.round(sim * 1000) / 1000,
    derivation_id: DRV,
  });
  const seqs = sessionScreenSeqs.get(ctx.id) ?? [];
  if (seqs[seqs.length - 1] !== key) seqs.push(key);
  sessionScreenSeqs.set(ctx.id, seqs);
  return { obs, isNew, method, sim };
}

function substepsFor(
  ctx: SessionCtx,
  stepId: string,
  edges: Edge[],
  start: number,
): { subs: SubStep[]; t: number; passObs: string[]; planTokens: number } {
  const subs: SubStep[] = [];
  let t = start;
  let i = 0;
  const passObs: string[] = [];
  let planTokens = 0;
  for (const [ei, e] of edges.entries()) {
    for (const [ai, a] of e.atoms.entries()) {
      const planMs = between(2500, 5200);
      const planIn = between(2200, 2700);
      const planOut = between(80, 160);
      planTokens += planIn + planOut;
      const shotKey = ei === 0 && ai === 0 ? ctx.screen : e.from;
      const planImg = images.get(shotKey) as ImageRef;
      let obsId: string | null = null;
      // Identification runs on plan screenshots where navigation happened (spec §20): the intermediate screen.
      if (ei > 0 && ai === 0) {
        const r = observe(ctx, stepId, e.from, t, 'plan_screenshot', { substep: i });
        obsId = r.obs.id;
        passObs.push(r.obs.id);
      }
      const yaml =
        a.type === 'Tap'
          ? { aiTap: '', locate: a.target }
          : a.type === 'Input'
            ? { aiInput: '', value: a.text, locate: a.target }
            : a.type === 'KeyboardPress'
              ? { aiKeyboardPress: '', keyName: a.key }
              : { aiScroll: '', direction: 'down' };
      subs.push({
        index: i++,
        kind: 'plan',
        status: 'finished',
        started_at: iso(t),
        duration_ms: planMs,
        thought: `${a.type === 'Input' ? 'Typing into' : a.type === 'KeyboardPress' ? 'Pressing a key in' : 'Clicking'} ${a.target}`,
        output: null,
        yaml_flow: [yaml],
        screenshot: planImg,
        observation_id: obsId,
        locate_prompt: null,
        center: null,
        rect: null,
        action_type: null,
        typed_text: null,
        key_name: null,
        scroll: null,
        tokens: { input: planIn, output: planOut, cache_read: 0, cache_write: 0, calls: 1 },
        error: null,
      });
      addUsage(ctx, stepId, t, {
        source: 'vision',
        purpose: 'plan',
        model: VISION_MODEL,
        input_tokens: planIn,
        output_tokens: planOut,
        image_count: 1,
        duration_ms: planMs,
      });
      t += planMs;
      const cx = between(260, 1200);
      const cy = between(80, 640);
      const rect = { left: cx - 60, top: cy - 18, width: 120, height: 36 };
      if (a.type !== 'KeyboardPress') {
        subs.push({
          index: i++,
          kind: 'locate',
          status: 'finished',
          started_at: iso(t),
          duration_ms: 0,
          thought: null,
          output: null,
          yaml_flow: null,
          screenshot: null,
          observation_id: null,
          locate_prompt: a.target,
          center: [cx, cy],
          rect,
          action_type: null,
          typed_text: null,
          key_name: null,
          scroll: null,
          tokens: null,
          error: null,
        });
      }
      const actMs = between(300, 2400);
      subs.push({
        index: i++,
        kind: 'action',
        status: 'finished',
        started_at: iso(t),
        duration_ms: actMs,
        thought: null,
        output: null,
        yaml_flow: null,
        screenshot: null,
        observation_id: null,
        locate_prompt: a.type === 'KeyboardPress' ? null : a.target,
        center: a.type === 'KeyboardPress' ? null : [cx, cy],
        rect: a.type === 'KeyboardPress' ? null : rect,
        action_type: a.type,
        typed_text: a.text ?? null,
        key_name: a.key ?? null,
        scroll: null,
        tokens: null,
        error: null,
      });
      t += actMs;
    }
  }
  // Final plan: Midscene confirms the goal is reached.
  const finMs = between(2200, 4200);
  const finIn = between(2100, 2500);
  planTokens += finIn + 40;
  subs.push({
    index: i++,
    kind: 'plan',
    status: 'finished',
    started_at: iso(t),
    duration_ms: finMs,
    thought: 'The goal is reached',
    output: 'done',
    yaml_flow: [],
    screenshot: images.get((edges[edges.length - 1] as Edge).variant ?? (edges[edges.length - 1] as Edge).to) as ImageRef,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: { input: finIn, output: 40, cache_read: 0, cache_write: 0, calls: 1 },
    error: null,
  });
  addUsage(ctx, stepId, t, {
    source: 'vision',
    purpose: 'plan',
    model: VISION_MODEL,
    input_tokens: finIn,
    output_tokens: 40,
    image_count: 1,
    duration_ms: finMs,
  });
  t += finMs;
  return { subs, t, passObs, planTokens };
}

const THOUGHTS: Record<string, string> = {
  'new:save_empty': 'What happens if I save a task without a title? A good form should block it with a clear message.',
  'tasks:filter_urgent': 'Filtering by the "urgent" label should show the urgent tasks I saw on the board.',
  'invite:send': 'Let me try inviting someone with an invalid email address.',
};

function brainThought(edges: Edge[]): string {
  const e = edges[edges.length - 1] as Edge;
  return (
    THOUGHTS[e.key] ??
    pick([
      `Next I will ${e.instruction}.`,
      `Let me check ${S.get(e.to)?.name ?? 'the next screen'}.`,
      `I have not looked at ${S.get(e.to)?.area ?? 'this'} much yet; going there.`,
    ])
  );
}

/** One act() step over 1-2 edges. */
function actStep(ctx: SessionCtx, edges: Edge[]): Step {
  const id = `stp_${ctx.id.slice(4)}x${pad(ctx.seq + 1)}`;
  const brainMs = between(1100, 2900);
  const start = ctx.t + brainMs;
  const before = ctx.lastImage;
  const { subs, t: afterAct, passObs, planTokens } = substepsFor(ctx, id, edges, start);
  const last = edges[edges.length - 1] as Edge;
  const settle = 600;
  const shotMs = between(250, 600);
  const describeMs = between(3600, 4800);
  const tObs = afterAct + settle + shotMs;
  const res = observe(ctx, id, last.to, tObs, ctx.repro ? 'repro' : 'after_act', { variant: last.variant });
  const identifyMs = between(40, 140);
  const end = tObs + describeMs + identifyMs;
  const descIn = between(1000, 1100);
  const descOut = between(110, 170);
  addUsage(ctx, id, tObs, {
    source: 'vision',
    purpose: 'describe',
    model: VISION_MODEL,
    input_tokens: descIn,
    output_tokens: descOut,
    image_count: 1,
    duration_ms: describeMs,
  });
  addUsage(ctx, id, ctx.t, {
    source: 'brain',
    purpose: 'brain_turn',
    model: BRAIN_MODEL,
    input_tokens: between(240, 330),
    output_tokens: between(40, 90),
    cache_read_tokens: 12000 + ctx.seq * 160,
    cache_write_tokens: between(0, 400),
    duration_ms: brainMs,
    cost_usd: Math.round(between(60, 95)) / 10000,
  });
  for (const e of edges) {
    const fromKey = e === edges[0] ? ctx.screen : e.from;
    knownEdges.add(`${fromKey}->${e.to}`);
    const k = `${fromKey}|${e.key}|${e.to}`;
    const agg = transitionsAgg.get(k);
    if (agg) {
      agg.n++;
      agg.last = id;
      agg.at = iso(tObs);
    } else transitionsAgg.set(k, { edge: e, fromKey, toKey: e.to, n: 1, first: id, last: id, at: iso(tObs) });
  }
  const step: Step = {
    id,
    project_id: PROJECT,
    run_id: ctx.runId,
    job_id: ctx.jobId,
    session_id: ctx.id,
    seq: ++ctx.seq,
    tool: 'act',
    instruction: edges.map((e) => e.instruction).join(', then '),
    brain_thought: brainThought(edges),
    started_at: iso(start),
    ended_at: iso(end),
    timings: {
      brain_ms: brainMs,
      wait_before_ms: brainMs,
      act_ms: afterAct - start,
      screenshot_ms: shotMs,
      describe_ms: describeMs,
      identify_ms: identifyMs,
      total_ms: end - start,
    },
    substeps: subs,
    screenshot_before: before,
    screenshot_after: res.obs.image,
    observation_ids: [...passObs, res.obs.id],
    screen_at_capture: {
      screen_id: screenId(last.to),
      name: (S.get(last.to) as ScreenDef).name,
      is_new: res.isNew,
      method: res.method === 'correction' ? 'embedding' : res.method,
      similarity: res.sim === null ? null : Math.round(res.sim * 1000) / 1000,
    },
    result: {
      status: 'ok',
      summary: `${last.instruction}: done`,
      error: null,
      verification: { outcome: 'exit', verified: true, method: 'pixel', retried: false, note: null },
    },
    vision_tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, calls: subs.filter((s) => s.kind === 'plan').length + 1 },
  };
  step.vision_tokens.input = planTokens + descIn;
  step.vision_tokens.output = descOut;
  steps.push(step);
  ctx.t = end;
  ctx.screen = last.to;
  ctx.lastImage = res.obs.image;
  ctx.lastObs = res.obs;
  return step;
}

/** look() or scroll() step: no navigation. look() on an unchanged screen reuses the description (cost rule 1). */
function stillStep(ctx: SessionCtx, tool: 'look' | 'scroll'): Step {
  const id = `stp_${ctx.id.slice(4)}x${pad(ctx.seq + 1)}`;
  const brainMs = between(1000, 2400);
  const start = ctx.t + brainMs;
  const shotMs = between(250, 600);
  const def = S.get(ctx.screen) as ScreenDef;
  const skip = tool === 'look' && ctx.lastObs !== null;
  const scroll = tool === 'scroll' ? Math.min(1, (ctx.lastObs?.scroll.vertical ?? 0) + 0.5) : (ctx.lastObs?.scroll.vertical ?? 0);
  const describeMs = skip ? null : between(3600, 4800);
  const tObs = start + shotMs;
  const res = observe(ctx, id, ctx.screen, tObs, 'look', { scroll, reuse: skip ? (ctx.lastObs as ScreenObservation) : undefined });
  const subs: SubStep[] = [];
  if (tool === 'scroll') {
    subs.push({
      index: 0,
      kind: 'action',
      status: 'finished',
      started_at: iso(start),
      duration_ms: 400,
      thought: null,
      output: null,
      yaml_flow: null,
      screenshot: null,
      observation_id: null,
      locate_prompt: null,
      center: null,
      rect: null,
      action_type: 'Scroll',
      typed_text: null,
      key_name: null,
      scroll: { direction: 'down', distance_px: 600 },
      tokens: null,
      error: null,
    });
  }
  if (!skip)
    addUsage(ctx, id, tObs, {
      source: 'vision',
      purpose: 'describe',
      model: VISION_MODEL,
      input_tokens: between(1000, 1100),
      output_tokens: between(110, 170),
      image_count: 1,
      duration_ms: describeMs ?? 0,
    });
  addUsage(ctx, id, ctx.t, {
    source: 'brain',
    purpose: 'brain_turn',
    model: BRAIN_MODEL,
    input_tokens: between(220, 300),
    output_tokens: between(30, 70),
    cache_read_tokens: 12000 + ctx.seq * 160,
    cache_write_tokens: 0,
    duration_ms: brainMs,
    cost_usd: Math.round(between(50, 80)) / 10000,
  });
  const end = tObs + (describeMs ?? 0) + 60;
  const step: Step = {
    id,
    project_id: PROJECT,
    run_id: ctx.runId,
    job_id: ctx.jobId,
    session_id: ctx.id,
    seq: ++ctx.seq,
    tool,
    instruction: tool === 'scroll' ? 'scroll down one page' : null,
    brain_thought: tool === 'scroll' ? `There is more content below on ${def.name}.` : 'Let me take a closer look at this screen.',
    started_at: iso(start),
    ended_at: iso(end),
    timings: {
      brain_ms: brainMs,
      wait_before_ms: brainMs,
      act_ms: tool === 'scroll' ? 400 : null,
      screenshot_ms: shotMs,
      describe_ms: describeMs,
      identify_ms: skip ? null : 70,
      total_ms: end - start,
    },
    substeps: subs,
    screenshot_before: ctx.lastImage,
    screenshot_after: res.obs.image,
    observation_ids: [res.obs.id],
    screen_at_capture: {
      screen_id: screenId(ctx.screen),
      name: def.name,
      is_new: res.isNew,
      method: skip ? 'identical_skip' : res.method === 'correction' ? 'embedding' : res.method,
      similarity: res.sim === null ? null : Math.round(res.sim * 1000) / 1000,
    },
    result: { status: 'ok', summary: null, error: null, verification: null },
    vision_tokens: { input: skip ? 0 : 1050, output: skip ? 0 : 140, cache_read: 0, cache_write: 0, calls: skip ? 0 : 1 },
  };
  steps.push(step);
  ctx.t = end;
  ctx.lastImage = res.obs.image;
  ctx.lastObs = res.obs;
  return step;
}

function newSession(p: {
  id: string;
  jobId: string;
  runId: string | null;
  personaId: string;
  agentId: string;
  build: string;
  start: number;
  index: number;
  screen?: string;
  repro?: boolean;
  ended?: boolean;
  endReason?: AgentSession['end_reason'];
  claude?: string;
}): SessionCtx {
  const persona = personas.find((x) => x.id === p.personaId) as Persona;
  const session: AgentSession = {
    id: p.id,
    job_id: p.jobId,
    agent_id: p.agentId,
    index: p.index,
    claude_session_id: p.claude ?? null,
    environment: {
      build_id: p.build,
      data_seed: 'seed-42',
      fresh_app: p.index === 1,
      app_clock: '2026-01-15T09:00:00.000Z',
      viewport: persona.viewport,
      locale: persona.locale,
      timezone: persona.timezone,
      platform: 'linux-container',
      vision_model: VISION_MODEL,
      vision_family: 'qwen3-vl',
      brain_model: BRAIN_MODEL,
      roverqa_version: '0.1.0',
    },
    started_at: iso(p.start),
    ended_at: null,
    end_reason: null,
    continuations: 0,
    peak_context_tokens: 0,
  };
  sessions.push(session);
  return {
    id: p.id,
    jobId: p.jobId,
    runId: p.runId,
    personaId: p.personaId,
    agentId: p.agentId,
    build: p.build,
    t: p.start,
    seq: 0,
    screen: p.screen ?? 'signin',
    lastImage: images.get(p.screen ?? 'signin') as ImageRef,
    lastObs: null,
    repro: !!p.repro,
  };
}

function endSession(ctx: SessionCtx, reason: AgentSession['end_reason'] | null) {
  const s = sessions.find((x) => x.id === ctx.id) as AgentSession;
  s.continuations = Math.floor(ctx.seq / 6);
  s.peak_context_tokens = 12000 + ctx.seq * 180;
  if (reason) {
    s.ended_at = iso(ctx.t + 2000);
    s.end_reason = reason;
  }
}

/** Random walk with optional area bias and scripted edges at given step numbers. */
function walk(
  ctx: SessionCtx,
  n: number,
  opts: { bias?: string[]; script?: Record<number, string>; onStep?: (s: Step, edgeKey: string) => void } = {},
) {
  let first = true;
  // Every session starts by looking at the screen it was handed.
  if (ctx.seq === 0) stillStep(ctx, 'look');
  while (ctx.seq < n) {
    const scripted = opts.script?.[ctx.seq];
    if (scripted) {
      for (const e of routeTo(ctx.screen, scripted)) {
        const s = actStep(ctx, [e]);
        opts.onStep?.(s, e.key);
      }
      continue;
    }
    if (ctx.screen === 'signin') {
      actStep(ctx, [E.get('signin:submit') as Edge]);
      continue;
    }
    const def = S.get(ctx.screen) as ScreenDef;
    const r = rnd();
    if (!first && r < 0.06) {
      stillStep(ctx, 'look');
      continue;
    }
    if (def.scrollV && r < 0.16) {
      stillStep(ctx, 'scroll');
      continue;
    }
    first = false;
    const out = EDGES.filter((e) => e.from === ctx.screen && e.key !== 'new:save_empty' && e.key !== 'invite:send');
    const weighted = out.flatMap((e) => (opts.bias?.includes(e.to) ? [e, e, e, e] : [e]));
    const e1 = pick(weighted);
    // Sometimes the brain sends a two-goal act; the screen passed through is identified from the plan screenshot.
    const next = EDGES.filter((e) => e.from === e1.to && e.key !== 'new:save_empty' && e.key !== 'invite:send');
    if (rnd() < 0.18 && next.length && ctx.seq + 1 < n) actStep(ctx, [e1, pick(next)]);
    else actStep(ctx, [e1]);
  }
}

// ------------------------------------------------------------------ main

function main() {
  rmSync(OUT, { recursive: true, force: true });
  rmSync(BLOBS, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  mkdirSync(BLOBS, { recursive: true });

  for (const def of SCREENS) storeImage(def.key, drawScreen(def));
  storeImage('task_new_err', drawScreen(S.get('task_new') as ScreenDef, 'task_new_err'));
  const cropF1 = { left: 380, top: 290, width: 520, height: 44 };
  storeImage('crop_f1', (canvases.get('task_new_err') as Canvas).crop(cropF1.left, cropF1.top, cropF1.width, cropF1.height), {
    key: 'task_new_err',
    rect: cropF1,
  });
  // The same region before the trigger (the symptom check compares before vs after).
  storeImage('crop_f1_before', (canvases.get('task_new') as Canvas).crop(cropF1.left, cropF1.top, cropF1.width, cropF1.height), {
    key: 'task_new',
    rect: cropF1,
  });
  const cropF2 = { left: 250, top: 380, width: 1000, height: 120 };
  storeImage('crop_f2', (canvases.get('tasks_empty') as Canvas).crop(cropF2.left, cropF2.top, cropF2.width, cropF2.height), {
    key: 'tasks_empty',
    rect: cropF2,
  });

  const agents: Agent[] = [
    {
      id: 'agt_container1',
      name: 'rover-agent-1',
      platform: 'linux-container',
      version: '0.1.0',
      status: 'busy',
      current_job_id: 'job_run3a',
      last_heartbeat_at: '2026-11-24T10:29:45.000Z',
      created_at: '2026-11-19T08:00:00.000Z',
    },
    {
      id: 'agt_container2',
      name: 'rover-agent-2',
      platform: 'linux-container',
      version: '0.1.0',
      status: 'busy',
      current_job_id: 'job_run3b',
      last_heartbeat_at: '2026-11-24T10:29:50.000Z',
      created_at: '2026-11-19T08:00:00.000Z',
    },
  ];

  const trigger: Record<string, { stepId: string; sessionId: string }> = {};
  const onStep = (s: Step, key: string) => {
    if ((key === 'new:save_empty' || key === 'tasks:filter_urgent' || key === 'invite:send') && !trigger[key])
      trigger[key] = { stepId: s.id, sessionId: s.session_id };
  };

  // Run 1: discovery, one agent, two Claude sessions (hand-over at the context cutoff).
  const r1Start = Date.parse('2026-11-20T09:00:00.000Z');
  const s1 = newSession({
    id: 'ses_run1a1',
    jobId: 'job_run1a',
    runId: 'run_tb0001',
    personaId: 'per_explorer',
    agentId: 'agt_container1',
    build: BUILD_A,
    start: r1Start + 15000,
    index: 1,
    claude: 'c0a1e1d2-0000-4000-8000-000000000001',
  });
  walk(s1, 46, { script: { 18: 'new:save_empty' }, onStep });
  endSession(s1, 'context_cutoff');
  const s2 = newSession({
    id: 'ses_run1a2',
    jobId: 'job_run1a',
    runId: 'run_tb0001',
    personaId: 'per_explorer',
    agentId: 'agt_container1',
    build: BUILD_A,
    start: s1.t + 5000,
    index: 2,
    screen: s1.screen,
    claude: 'c0a1e1d2-0000-4000-8000-000000000002',
  });
  walk(s2, 30, { bias: ['settings_profile', 'settings_labels', 'members', 'search'] });
  endSession(s2, 'job_end');

  // Run 2: mission by the adversarial persona.
  const r2Start = Date.parse('2026-11-21T14:00:00.000Z');
  const s3 = newSession({
    id: 'ses_run2a1',
    jobId: 'job_run2a',
    runId: 'run_tb0002',
    personaId: 'per_breaker',
    agentId: 'agt_container2',
    build: BUILD_A,
    start: r2Start + 12000,
    index: 1,
    claude: 'c0a1e1d2-0000-4000-8000-000000000003',
  });
  walk(s3, 34, { bias: ['tasks', 'tasks_empty', 'task_new', 'task_detail', 'task_edit'], script: { 9: 'tasks:filter_urgent' }, onStep });
  endSession(s3, 'job_end');

  // Repro jobs on a fresh app: shortest known path + trigger.
  const s4 = newSession({
    id: 'ses_repro1',
    jobId: 'job_repro1',
    runId: null,
    personaId: 'per_explorer',
    agentId: 'agt_container2',
    build: BUILD_A,
    start: Date.parse('2026-11-20T11:30:00.000Z'),
    index: 1,
    repro: true,
  });
  stillStep(s4, 'look');
  for (const e of routeTo('signin', 'new:save_empty')) actStep(s4, [e]);
  endSession(s4, 'job_end');
  const s5 = newSession({
    id: 'ses_repro2',
    jobId: 'job_repro2',
    runId: null,
    personaId: 'per_explorer',
    agentId: 'agt_container1',
    build: BUILD_A,
    start: Date.parse('2026-11-21T16:10:00.000Z'),
    index: 1,
    repro: true,
  });
  stillStep(s5, 'look');
  for (const e of routeTo('signin', 'tasks:filter_urgent')) actStep(s5, [e]);
  endSession(s5, 'job_end');

  // Run 3: discovery with two agents on a new build, still running.
  const r3Start = Date.parse('2026-11-24T10:00:00.000Z');
  const s6 = newSession({
    id: 'ses_run3a1',
    jobId: 'job_run3a',
    runId: 'run_tb0003',
    personaId: 'per_explorer',
    agentId: 'agt_container1',
    build: BUILD_B,
    start: r3Start + 14000,
    index: 1,
    claude: 'c0a1e1d2-0000-4000-8000-000000000006',
  });
  walk(s6, 22, { bias: ['projects', 'project_detail'] });
  endSession(s6, null);
  const s7 = newSession({
    id: 'ses_run3b1',
    jobId: 'job_run3b',
    runId: 'run_tb0003',
    personaId: 'per_bigscreen',
    agentId: 'agt_container2',
    build: BUILD_B,
    start: r3Start + 16000,
    index: 1,
    claude: 'c0a1e1d2-0000-4000-8000-000000000007',
  });
  walk(s7, 18, { bias: ['members', 'member_invite'], script: { 11: 'invite:send' }, onStep });
  endSession(s7, null);

  const sessionById = (id: string) => sessions.find((x) => x.id === id) as AgentSession;
  const endOf = (id: string) => sessionById(id).ended_at as string;
  const fleetDiscovery = (persona: string, minutes: number, count = 1) => ({
    persona_id: persona,
    count,
    mode: { kind: 'discovery' as const, end: { kind: 'duration' as const, minutes }, randomness: 0.15 },
  });

  runs.push(
    {
      id: 'run_tb0001',
      project_id: PROJECT,
      status: 'completed',
      fleet: [fleetDiscovery('per_explorer', 60)],
      build_id: BUILD_A,
      changelog: null,
      created_at: iso(r1Start),
      started_at: iso(r1Start + 10000),
      ended_at: endOf('ses_run1a2'),
      end_reason: 'timeout',
      report: null,
    },
    {
      id: 'run_tb0002',
      project_id: PROJECT,
      status: 'completed',
      fleet: [
        {
          persona_id: 'per_breaker',
          count: 1,
          mode: {
            kind: 'mission',
            goal: 'Try to break filtering and sorting on the task list.',
            timeout_minutes: 30,
            no_timeout_acknowledged: false,
          },
        },
      ],
      build_id: BUILD_A,
      changelog: null,
      created_at: iso(r2Start),
      started_at: iso(r2Start + 8000),
      ended_at: endOf('ses_run2a1'),
      end_reason: 'done',
      report: null,
    },
    {
      id: 'run_tb0003',
      project_id: PROJECT,
      status: 'running',
      fleet: [fleetDiscovery('per_explorer', 120), fleetDiscovery('per_bigscreen', 120)],
      build_id: BUILD_B,
      changelog: 'Members: new invite dialog with role picker.\nProjects: archive button on project detail.',
      created_at: iso(r3Start),
      started_at: iso(r3Start + 9000),
      ended_at: null,
      end_reason: null,
      report: null,
    },
  );
  const mkJob = (j: Partial<Job> & Pick<Job, 'id' | 'kind' | 'persona_id' | 'status'>): Job => ({
    project_id: PROJECT,
    run_id: null,
    mode: null,
    finding_id: null,
    agent_id: null,
    created_at: iso(r1Start),
    started_at: null,
    ended_at: null,
    outcome_summary: null,
    ...j,
  });
  jobs.push(
    mkJob({
      id: 'job_run1a',
      run_id: 'run_tb0001',
      kind: 'discovery',
      persona_id: 'per_explorer',
      mode: runs[0]?.fleet[0]?.mode ?? null,
      agent_id: 'agt_container1',
      status: 'completed',
      created_at: iso(r1Start),
      started_at: sessionById('ses_run1a1').started_at,
      ended_at: endOf('ses_run1a2'),
    }),
    mkJob({
      id: 'job_run2a',
      run_id: 'run_tb0002',
      kind: 'mission',
      persona_id: 'per_breaker',
      mode: runs[1]?.fleet[0]?.mode ?? null,
      agent_id: 'agt_container2',
      status: 'completed',
      created_at: iso(r2Start),
      started_at: sessionById('ses_run2a1').started_at,
      ended_at: endOf('ses_run2a1'),
      outcome_summary: 'Filtering by label returns no results for labels that exist on the board; sorting works. Reported one suspect.',
    }),
    mkJob({
      id: 'job_repro1',
      kind: 'repro',
      persona_id: 'per_explorer',
      finding_id: 'fnd_tb0001',
      agent_id: 'agt_container2',
      status: 'completed',
      created_at: sessionById('ses_repro1').started_at,
      started_at: sessionById('ses_repro1').started_at,
      ended_at: endOf('ses_repro1'),
    }),
    mkJob({
      id: 'job_repro2',
      kind: 'repro',
      persona_id: 'per_explorer',
      finding_id: 'fnd_tb0002',
      agent_id: 'agt_container1',
      status: 'completed',
      created_at: sessionById('ses_repro2').started_at,
      started_at: sessionById('ses_repro2').started_at,
      ended_at: endOf('ses_repro2'),
    }),
    mkJob({
      id: 'job_run3a',
      run_id: 'run_tb0003',
      kind: 'discovery',
      persona_id: 'per_explorer',
      mode: runs[2]?.fleet[0]?.mode ?? null,
      agent_id: 'agt_container1',
      status: 'running',
      created_at: iso(r3Start),
      started_at: sessionById('ses_run3a1').started_at,
    }),
    mkJob({
      id: 'job_run3b',
      run_id: 'run_tb0003',
      kind: 'discovery',
      persona_id: 'per_bigscreen',
      mode: runs[2]?.fleet[1]?.mode ?? null,
      agent_id: 'agt_container2',
      status: 'running',
      created_at: iso(r3Start),
      started_at: sessionById('ses_run3b1').started_at,
    }),
  );

  // ---------------- derived map
  const derivations: Derivation[] = [
    {
      id: DRV,
      project_id: PROJECT,
      reason: 'correction',
      matcher_version: 'm1-key+e5-canonical',
      embedder_model: 'Xenova/multilingual-e5-small',
      match_threshold: 0.985,
      started_at: '2026-11-24T10:20:00.000Z',
      finished_at: '2026-11-24T10:20:01.200Z',
      map_version: 7,
    },
  ];
  // Story: early on, Settings › Profile was split into two screens; the user merged them. The board was renamed.
  const profileObs = observations.filter((o) => members.find((m) => m.observation_id === o.id)?.screen_id === screenId('settings_profile'));
  const corrections: MapCorrection[] = [];
  const uncertain: UncertainPair[] = [];
  if (profileObs.length >= 2) {
    const [a, b] = profileObs as [ScreenObservation, ScreenObservation];
    const mb = members.find((m) => m.observation_id === b.id) as ScreenMember;
    mb.method = 'correction';
    corrections.push({
      id: 'cor_tb0001',
      project_id: PROJECT,
      created_at: '2026-11-21T09:12:00.000Z',
      created_by: 'admin',
      undone_at: null,
      change: {
        kind: 'merge',
        anchor_observation_ids: [a.id, b.id],
        name: 'Settings › Profile',
        screen_ids_at_time: [screenId('settings_profile'), 'scr_settingsprofile2'],
      },
    });
    uncertain.push({
      id: 'unc_tb0001',
      project_id: PROJECT,
      observation_id: b.id,
      candidate_screen_id: screenId('settings_profile'),
      assigned_screen_id: screenId('settings_profile'),
      similarity: 0.981,
      grey_zone_choice: 'none',
      status: 'resolved_same',
      resolution_correction_id: 'cor_tb0001',
      created_at: b.captured_at,
      derivation_id: DRV,
    });
  }
  const boardObs = observations.find((o) => o.identity_key.area === 'board') as ScreenObservation;
  corrections.push({
    id: 'cor_tb0002',
    project_id: PROJECT,
    created_at: '2026-11-21T09:14:00.000Z',
    created_by: 'admin',
    undone_at: null,
    change: { kind: 'rename', anchor_observation_id: boardObs.id, name: 'Board overview', screen_id_at_time: screenId('board') },
  });
  const labelsObs = observations.find((o) => o.description.title === 'Labels');
  if (labelsObs)
    uncertain.push({
      id: 'unc_tb0002',
      project_id: PROJECT,
      observation_id: labelsObs.id,
      candidate_screen_id: screenId('settings_profile'),
      assigned_screen_id: screenId('settings_labels'),
      similarity: 0.978,
      grey_zone_choice: 'none',
      status: 'open',
      resolution_correction_id: null,
      created_at: labelsObs.captured_at,
      derivation_id: DRV,
    });
  // Two more look-alikes for the review pass: an empty task list vs the list, an edit dialog vs the new-task dialog.
  const lookAlikes: [string, string, number][] = [
    ['tasks_empty', 'tasks', 0.976],
    ['task_edit', 'task_new', 0.974],
  ];
  lookAlikes.forEach(([own, candidate, similarity], i) => {
    const o = observations.filter((x) => members.find((m) => m.observation_id === x.id)?.screen_id === screenId(own))[1];
    if (!o) return;
    uncertain.push({
      id: `unc_tb000${i + 3}`,
      project_id: PROJECT,
      observation_id: o.id,
      candidate_screen_id: screenId(candidate),
      assigned_screen_id: screenId(own),
      similarity,
      grey_zone_choice: 'none',
      status: 'open',
      resolution_correction_id: null,
      created_at: o.captured_at,
      derivation_id: DRV,
    });
  });

  const screens: Screen[] = SCREENS.filter((d) => seenScreens.has(d.key)).map((d) => {
    const mine = members.filter((m) => m.screen_id === screenId(d.key));
    const canon = observations.find((o) => o.id === mine[0]?.observation_id) as ScreenObservation;
    const bands = [...(scrollSeen.get(d.key) ?? [])].sort((x, y) => x - y);
    return {
      id: screenId(d.key),
      project_id: PROJECT,
      name: d.key === 'board' ? 'Board overview' : d.name,
      name_source: d.key === 'board' ? 'user' : 'auto',
      identity_key: canon.identity_key,
      canonical_observation_id: canon.id,
      canonical_text: canon.canonical_text,
      thumbnail: images.get(d.key) as ImageRef,
      visit_count: steps.filter(
        (s) => s.screen_at_capture.screen_id === screenId(d.key) && s.tool !== 'scroll' && s.screen_at_capture.method !== 'identical_skip',
      ).length,
      observation_count: mine.length,
      first_seen_at: firstSeen.get(d.key) ?? null,
      last_seen_at: lastSeen.get(d.key) ?? null,
      regions_seen: bands,
      has_unseen_scroll: !!d.scrollV && bands.length < 2,
      seed_only: false,
      changed_in_build: d.key === 'member_invite' ? BUILD_B : null,
      derivation_id: DRV,
    };
  });
  // Steps referencing the board report the renamed name from now on in the map, not in the raw step.
  let trnN = 0;
  const transitions: Transition[] = [...transitionsAgg.values()].map((a) => ({
    id: `trn_tb${pad(++trnN, 4)}`,
    project_id: PROJECT,
    from_screen_id: screenId(a.fromKey),
    to_screen_id: screenId(a.toKey),
    action: a.edge.instruction,
    action_kind: a.edge.kind,
    replay: a.edge.atoms.map((x) =>
      x.type === 'Tap'
        ? { aiTap: '', locate: x.target }
        : x.type === 'Input'
          ? { aiInput: '', value: x.text, locate: x.target }
          : { aiKeyboardPress: '', keyName: x.key },
    ),
    traversals: a.n,
    outcome_count: 1,
    nondeterministic: false,
    first_step_id: a.first,
    last_step_id: a.last,
    last_seen_at: a.at,
    derivation_id: DRV,
  }));

  const FLOWS: [string, string[], string[]][] = [
    ['Sign in and reach the board', ['signin', 'board'], ['input', 'input', 'tap']],
    ['Create a task from the task list', ['tasks', 'task_new', 'tasks'], ['tap', 'input', 'tap']],
    ['Edit an existing task', ['task_detail', 'task_edit', 'task_detail'], ['tap', 'input', 'tap']],
    ['Filter tasks by label', ['tasks', 'tasks_empty'], ['tap', 'tap']],
    ['Invite a team member', ['members', 'member_invite', 'members'], ['tap', 'input', 'tap']],
    ['Browse a project', ['projects', 'project_detail', 'projects'], ['tap', 'back']],
  ];
  let flwN = 0;
  const flows: Flow[] = FLOWS.map(([intent, keys, kinds]) => {
    const hits: string[] = [];
    let times = 0;
    let lastAt: string | null = null;
    for (const [sid, seqs] of sessionScreenSeqs) {
      for (let i = 0; i + keys.length <= seqs.length; i++) {
        if (keys.every((k, j) => seqs[i + j] === k)) {
          times++;
          if (!hits.includes(sid)) hits.push(sid);
          lastAt = sessionById(sid).ended_at ?? sessionById(sid).started_at;
        }
      }
    }
    flwN++;
    return {
      id: `flw_tb${pad(flwN, 4)}`,
      project_id: PROJECT,
      intent,
      intent_embedding: { table: 'vec_flow_intents', rowid: flwN, model: 'Xenova/multilingual-e5-small', dims: 384 },
      screen_ids: keys.map(screenId),
      action_kinds: kinds,
      times_covered: times,
      last_covered_at: lastAt,
      session_ids: hits,
      derivation_id: DRV,
    };
  });

  // ---------------- findings
  const stepById = (id: string) => steps.find((s) => s.id === id) as Step;
  const t1 = trigger['new:save_empty'] as { stepId: string; sessionId: string };
  const t2 = trigger['tasks:filter_urgent'] as { stepId: string; sessionId: string };
  const t3 = trigger['invite:send'] as { stepId: string; sessionId: string };
  const reproPath = (edgeKey: string) =>
    routeTo('signin', edgeKey).map((e) => ({
      instruction: e.instruction,
      transition_id: transitions.find((t) => t.action === e.instruction)?.id ?? null,
      expected_screen_id: screenId(e.to),
      trigger: e.key === edgeKey,
    }));
  const lastStepOf = (sid: string) => steps.filter((s) => s.session_id === sid).at(-1) as Step;
  const ev = (
    at: string,
    from: Finding['status'] | null,
    to: Finding['status'],
    actor: 'agent' | 'control' | 'user',
    note: string | null = null,
  ) => ({ at, from, to, actor, note });
  const plus = (t: string, ms: number) => iso(Date.parse(t) + ms);

  const f1At = stepById(t1.stepId).ended_at;
  const r1 = sessionById('ses_repro1');
  const f2At = stepById(t2.stepId).ended_at;
  const r2 = sessionById('ses_repro2');
  const f3At = stepById(t3.stepId).ended_at;
  const firstStep = (instruction: string) => {
    const s = steps.find((x) => x.instruction === instruction) as Step;
    return { stepId: s.id, sessionId: s.session_id };
  };
  const t4 = firstStep('open the first task in the list');
  const t5 = firstStep('click the Labels tab');
  const f4At = stepById(t4.stepId).ended_at;
  const f5At = stepById(t5.stepId).ended_at;
  const t6 = firstStep('open Members');
  const f6At = stepById(t6.stepId).ended_at;

  // Repro cause analysis (docs/findings.md#shortest-repro-path): one finding per layer.
  const REPLAYED = new Set<Step['tool']>(['act', 'route_to', 'scroll']);
  /** Every replayable step of the reporting session up to the trigger. */
  const fullPathOf = (t: { stepId: string; sessionId: string }): ReproStep[] => {
    const upTo = stepById(t.stepId).seq;
    return steps
      .filter((s) => s.session_id === t.sessionId && s.seq <= upTo && REPLAYED.has(s.tool))
      .map((s) => ({
        instruction: s.instruction ?? s.tool,
        transition_id: null,
        expected_screen_id: s.screen_at_capture.screen_id,
        trigger: s.id === t.stepId,
        source_step_id: s.id,
        actions: [],
        expected_after: s.screenshot_after,
        role: s.id === t.stepId ? ('trigger' as const) : ('step' as const),
        relevance: null,
        reason: null,
      }));
  };
  /** Mark steps of a full path: relevance + reason by source step id. */
  const mark = (path: ReproStep[], marks: Record<string, [ReproStep['relevance'], string | null, ReproStep['role']?]>) =>
    path.map((s) => {
      const m = s.source_step_id ? marks[s.source_step_id] : undefined;
      return m ? { ...s, relevance: m[0], reason: m[1], role: m[2] ?? s.role } : s;
    });
  /** The short path of a direct repro: the map route from sign-in (preamble), routes, the trigger. */
  const shortPath = (edgeKey: string, t: { stepId: string }, relevance: ReproStep['relevance']): ReproStep[] =>
    reproPath(edgeKey).map((s, i, all) => ({
      ...s,
      source_step_id: i === all.length - 1 ? t.stepId : null,
      actions: [],
      expected_after: null,
      role: i === all.length - 1 ? ('trigger' as const) : i === 0 ? ('preamble' as const) : ('route' as const),
      relevance: i === all.length - 1 ? relevance : null,
      reason: null,
    }));
  const replayable = (t: { stepId: string; sessionId: string }) =>
    fullPathOf(t)
      .filter((s) => !s.trigger)
      .map((s) => s.source_step_id as string);
  let hypN = 0;
  const hyp = (
    over: Partial<ReproHypothesis> & Pick<ReproHypothesis, 'layer' | 'rank' | 'summary' | 'status' | 'attempts' | 'reproduced'>,
    at: string,
    path: ReproStep[] = [],
  ): ReproHypothesis => ({
    id: `hyp_tb${pad(++hypN, 4)}`,
    causes: [],
    setup: [],
    path,
    job_id: null,
    note: null,
    created_at: at,
    ended_at: plus(at, 90_000),
    ...over,
  });
  const analysis = (
    o: Pick<ReproAnalysis, 'layer' | 'verified' | 'flaky' | 'cause' | 'short_path' | 'full_path' | 'hypotheses' | 'note'>,
    at: string,
  ): ReproAnalysis => ({
    status: 'done',
    stage: null,
    ...o,
    metrics: {
      replays: o.hypotheses.reduce((s, h) => s + h.attempts, 0),
      analyses: new Set(o.hypotheses.filter((h) => h.layer !== 'direct').map((h) => h.layer)).size,
      steps_before: o.full_path.length,
      steps_after: o.short_path.length,
    },
    started_at: at,
    ended_at: plus(at, o.hypotheses.length * 100_000),
  });

  const findings: Finding[] = [
    {
      id: 'fnd_tb0001',
      project_id: PROJECT,
      status: 'filed',
      title: 'Saving a task with an empty title shows a raw "{title}" placeholder',
      severity: 'S3',
      expected: 'A readable validation message such as "Title is required".',
      actual: 'The message under the Title field reads "{title} is required".',
      reported_steps: 'Signed in, opened Tasks, clicked New task, clicked Save without typing a title.',
      symptom_check: 'Does the dialog show the text "{title} is required" with literal curly braces?',
      screen_id: screenId('task_new'),
      reported_step_id: t1.stepId,
      reported_session_id: t1.sessionId,
      reported_at: f1At,
      dedupe_key: sha('tasks|dialog|new task|raw placeholder title required').slice(0, 16),
      dedupe_embedding: { table: 'vec_findings', rowid: 1, model: 'Xenova/multilingual-e5-small', dims: 384 },
      duplicate_of: null,
      evidence: [
        {
          kind: 'screenshot',
          image: images.get('task_new_err') as ImageRef,
          step_id: t1.stepId,
          caption: 'After clicking Save with an empty title',
        },
        {
          kind: 'crop',
          image: images.get('crop_f1') as ImageRef,
          step_id: lastStepOf('ses_repro1').id,
          caption: 'The validation message (repro)',
        },
        { kind: 'step', step_id: lastStepOf('ses_repro1').id, caption: 'Repro trigger step' },
      ],
      repro_path: reproPath('new:save_empty'),
      repro_analysis: analysis(
        {
          layer: 'direct',
          verified: true,
          flaky: false,
          cause: null,
          short_path: shortPath('new:save_empty', t1, 'verified'),
          full_path: mark(fullPathOf(t1), { [t1.stepId]: ['verified', null] }),
          hypotheses: [
            hyp(
              {
                layer: 'direct',
                rank: 1,
                summary: 'Needs no history: open New task and click Save with an empty title',
                status: 'reproduced',
                job_id: 'job_repro1',
                attempts: 3,
                reproduced: 3,
              },
              plus(r1.ended_at as string, 10_000),
              shortPath('new:save_empty', t1, 'verified'),
            ),
          ],
          note: null,
        },
        plus(r1.ended_at as string, 10_000),
      ),
      repro_attempts: [
        {
          id: 'rep_tb0001',
          job_id: 'job_repro1',
          started_at: r1.started_at,
          ended_at: r1.ended_at,
          outcome: 'reproduced',
          failed_at_step: null,
          vision_check: {
            question: 'Does the dialog show the text "{title} is required" with literal curly braces?',
            answer: 'yes',
            explanation: 'The red text under the Title field reads "{TITLE} IS REQUIRED".',
            image: images.get('crop_f1') as ImageRef,
            before_image: images.get('crop_f1_before') as ImageRef,
          },
        },
      ],
      issue: {
        repo: 'example-org/taskboard',
        number: 42,
        url: 'https://github.com/example-org/taskboard/issues/42',
        evidence_commit_sha: sha('evidence-f1').slice(0, 40),
        evidence_paths: ['rover/fnd_tb0001/after.png', 'rover/fnd_tb0001/crop.png', 'rover/fnd_tb0001/replay.yaml'],
        seen_again_count: 1,
        last_seen_again_comment_at: '2026-11-21T15:02:00.000Z',
      },
      history: [
        ev(f1At, null, 'suspect', 'agent'),
        ev(plus(f1At, 2000), 'suspect', 'repro_queued', 'control'),
        ev(r1.started_at, 'repro_queued', 'repro_running', 'control'),
        ev(r1.ended_at as string, 'repro_running', 'reproduced', 'control'),
        ev(plus(r1.ended_at as string, 5000), 'reproduced', 'confirmed', 'control', 'Vision check: yes'),
        ev(plus(r1.ended_at as string, 9000), 'confirmed', 'filed', 'control', 'Issue #42'),
      ],
      updated_at: plus(r1.ended_at as string, 9000),
    },
    {
      id: 'fnd_tb0002',
      project_id: PROJECT,
      status: 'confirmed',
      title: 'Filtering tasks by an existing label shows "No tasks match"',
      severity: 'S2',
      expected: 'Tasks labelled "urgent" (visible on the board) are listed.',
      actual: 'The list shows the empty state "No tasks match".',
      reported_steps: 'Opened Tasks, clicked Filter, chose the "urgent" label.',
      symptom_check: 'Does the task list show "No tasks match" while the filter "urgent" is active?',
      screen_id: screenId('tasks_empty'),
      reported_step_id: t2.stepId,
      reported_session_id: t2.sessionId,
      reported_at: f2At,
      dedupe_key: sha('tasks|empty-state|none|label filter returns no results').slice(0, 16),
      dedupe_embedding: { table: 'vec_findings', rowid: 2, model: 'Xenova/multilingual-e5-small', dims: 384 },
      duplicate_of: null,
      evidence: [
        {
          kind: 'screenshot',
          image: images.get('tasks_empty') as ImageRef,
          step_id: t2.stepId,
          caption: 'Empty state after filtering by "urgent"',
        },
        {
          kind: 'crop',
          image: images.get('crop_f2') as ImageRef,
          step_id: lastStepOf('ses_repro2').id,
          caption: 'Empty-state message (repro)',
        },
      ],
      repro_path: reproPath('tasks:filter_urgent'),
      repro_analysis: (() => {
        const at = plus(r2.ended_at as string, 5_000);
        const seq = (n: number) => (steps.find((s) => s.session_id === t2.sessionId && s.seq === n) as Step).id;
        const [del, confirm] = [seq(5), seq(6)];
        const causes = [
          { step_id: del, reason: 'Opens the first task, the only one labelled "urgent", and starts deleting it' },
          { step_id: confirm, reason: 'Confirms the delete; the label filter still offers "urgent" but its index lost the other tasks' },
        ];
        const full = mark(fullPathOf(t2), {
          [del]: ['verified', causes[0]!.reason, 'cause'],
          [confirm]: ['verified', causes[1]!.reason, 'cause'],
          [t2.stepId]: ['verified', null],
        });
        const direct = shortPath('tasks:filter_urgent', t2, 'likely');
        const fromFull = (id: string) => full.find((s) => s.source_step_id === id) as ReproStep;
        const short: ReproStep[] = [...direct.slice(0, -1), fromFull(del), fromFull(confirm), { ...direct.at(-1)!, relevance: 'verified' }];
        return analysis(
          {
            layer: 'recorded',
            verified: true,
            flaky: false,
            cause: 'Deleting the "urgent" task breaks the label filter for the remaining tasks',
            short_path: short,
            full_path: full,
            hypotheses: [
              hyp(
                {
                  layer: 'direct',
                  rank: 1,
                  summary: 'Needs no history: filter the task list by "urgent"',
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                at,
                direct,
              ),
              hyp(
                {
                  layer: 'recorded',
                  rank: 1,
                  summary: 'Deleting a labelled task leaves the label filter with a stale index',
                  causes,
                  status: 'reproduced',
                  attempts: 3,
                  reproduced: 3,
                },
                plus(at, 100_000),
                short,
              ),
              hyp(
                {
                  layer: 'recorded',
                  rank: 2,
                  summary: 'Saving a new task right before filtering resets the filter index',
                  causes: [{ step_id: seq(10), reason: 'Saves a new task; the filter runs on the list it reloaded' }],
                  status: 'skipped',
                  attempts: 0,
                  reproduced: 0,
                  note: 'the best candidate reproduced',
                  ended_at: null,
                },
                plus(at, 100_000),
              ),
            ],
            note: null,
          },
          at,
        );
      })(),
      repro_attempts: [
        {
          id: 'rep_tb0002',
          job_id: 'job_repro2',
          started_at: r2.started_at,
          ended_at: r2.ended_at,
          outcome: 'reproduced',
          failed_at_step: null,
          vision_check: {
            question: 'Does the task list show "No tasks match" while the filter "urgent" is active?',
            answer: 'yes',
            explanation: 'The filter bar shows "urgent" and the list area shows "No tasks match".',
            image: images.get('crop_f2') as ImageRef,
          },
        },
      ],
      issue: null,
      history: [
        ev(f2At, null, 'suspect', 'agent'),
        ev(plus(f2At, 2000), 'suspect', 'repro_queued', 'control'),
        ev(r2.started_at, 'repro_queued', 'repro_running', 'control'),
        ev(r2.ended_at as string, 'repro_running', 'reproduced', 'control'),
        ev(plus(r2.ended_at as string, 4000), 'reproduced', 'confirmed', 'control', 'Vision check: yes'),
      ],
      updated_at: plus(r2.ended_at as string, 4000),
    },
    {
      id: 'fnd_tb0003',
      project_id: PROJECT,
      status: 'suspect',
      title: 'Invite dialog accepts an invalid email address',
      severity: 'S4',
      expected: 'An error such as "Enter a valid email address"; the dialog stays open.',
      actual: 'The dialog closed and the members list shows no new entry and no message.',
      reported_steps: 'Opened Members, clicked Invite, typed "not-an-email", clicked Send.',
      symptom_check: 'Is the invite dialog closed with no error message visible?',
      screen_id: screenId('members'),
      reported_step_id: t3.stepId,
      reported_session_id: t3.sessionId,
      reported_at: f3At,
      dedupe_key: sha('members|list|none|invite accepts invalid email').slice(0, 16),
      dedupe_embedding: { table: 'vec_findings', rowid: 3, model: 'Xenova/multilingual-e5-small', dims: 384 },
      duplicate_of: null,
      evidence: [
        {
          kind: 'screenshot',
          image: images.get('members') as ImageRef,
          step_id: t3.stepId,
          caption: 'After clicking Send with an invalid email',
        },
      ],
      repro_path: [],
      repro_attempts: [],
      issue: null,
      history: [ev(f3At, null, 'suspect', 'agent')],
      updated_at: f3At,
    },
    (() => {
      // Layer 3: nothing recorded explains it; it needs a minute of idle time before the click.
      const confirmedAt = plus(f4At, 600_000);
      const at = plus(confirmedAt, 5_000);
      const full = mark(fullPathOf(t4), { [t4.stepId]: ['verified', null] });
      const direct = shortPath('tasks:open', t4, 'likely');
      const wait: ReproStep = {
        instruction: 'Wait 60 seconds without touching the app',
        transition_id: null,
        expected_screen_id: screenId('tasks'),
        trigger: false,
        source_step_id: null,
        actions: [],
        expected_after: null,
        setup: { kind: 'wait', instruction: 'Wait 60 seconds without touching the app', wait_ms: 60_000, scroll: null },
        role: 'setup',
        relevance: 'verified',
        reason: 'The session token is refreshed only on activity; after a minute idle the detail request fails',
      };
      const short: ReproStep[] = [...direct.slice(0, -1), wait, { ...direct.at(-1)!, relevance: 'verified' }];
      const others = replayable(t4);
      return {
        id: 'fnd_tb0004',
        project_id: PROJECT,
        status: 'filed' as const,
        title: 'Opening a task after a minute idle shows a blank detail page',
        severity: 'S2' as const,
        expected: 'The task detail page with the title, description and comments.',
        actual: 'The detail page stays blank with a spinner in the header.',
        reported_steps: 'Browsed the board and projects, came back to Tasks a while later and opened the first task.',
        symptom_check: 'Is the task detail page blank apart from a spinner in the header?',
        screen_id: screenId('task_detail'),
        reported_step_id: t4.stepId,
        reported_session_id: t4.sessionId,
        reported_at: f4At,
        dedupe_key: sha('tasks|detail|none|blank detail page after idle').slice(0, 16),
        dedupe_embedding: { table: 'vec_findings', rowid: 4, model: 'Xenova/multilingual-e5-small', dims: 384 },
        duplicate_of: null,
        evidence: [
          { kind: 'screenshot', image: images.get('task_detail') as ImageRef, step_id: t4.stepId, caption: 'After opening the task' },
        ],
        repro_path: full,
        repro_analysis: analysis(
          {
            layer: 'inferred',
            verified: true,
            flaky: false,
            cause: 'needed: 60 s wait before the click',
            short_path: short,
            full_path: full,
            hypotheses: [
              hyp(
                {
                  layer: 'direct',
                  rank: 1,
                  summary: 'Needs no history: open the first task',
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                at,
                direct,
              ),
              hyp(
                {
                  layer: 'recorded',
                  rank: 1,
                  summary: 'Visiting another area first leaves a stale list behind',
                  causes: others.slice(-1).map((step_id) => ({ step_id, reason: 'Leaves Tasks for another area before coming back' })),
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                plus(at, 100_000),
              ),
              hyp(
                {
                  layer: 'inferred',
                  rank: 1,
                  summary: 'A double click on the task opens it twice and the second request cancels the first',
                  setup: [
                    {
                      before_step_id: null,
                      action: { kind: 'act', instruction: 'Double-click the first task within 300 ms', wait_ms: null, scroll: null },
                    },
                  ],
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                plus(at, 200_000),
              ),
              hyp(
                {
                  layer: 'inferred',
                  rank: 2,
                  summary: 'The session goes stale after a minute without activity',
                  setup: [{ before_step_id: null, action: wait.setup! }],
                  status: 'reproduced',
                  attempts: 3,
                  reproduced: 3,
                },
                plus(at, 300_000),
                short,
              ),
            ],
            note: null,
          },
          at,
        ),
        repro_attempts: [],
        issue: {
          repo: 'example-org/taskboard',
          number: 43,
          url: 'https://github.com/example-org/taskboard/issues/43',
          evidence_commit_sha: sha('evidence-f4').slice(0, 40),
          evidence_paths: ['rover/fnd_tb0004/after.png'],
          seen_again_count: 0,
          last_seen_again_comment_at: null,
          labels: ['rover', 'rover:repro-inferred'],
        },
        history: [
          ev(f4At, null, 'suspect', 'agent'),
          ev(plus(f4At, 2000), 'suspect', 'repro_queued', 'control'),
          ev(plus(f4At, 60_000), 'repro_queued', 'repro_running', 'control'),
          ev(plus(f4At, 540_000), 'repro_running', 'reproduced', 'control', '3/3 attempts reproduced'),
          ev(confirmedAt, 'reproduced', 'confirmed', 'control', 'reproduced on a fresh app; no duplicate'),
          ev(plus(confirmedAt, 3_000), 'confirmed', 'filed', 'control', 'issue #43'),
        ],
        updated_at: plus(at, 400_000),
      } satisfies Finding;
    })(),
    (() => {
      // Unexplained: no shorter path reproduced; the full recording stands.
      const confirmedAt = plus(f5At, 600_000);
      const at = plus(confirmedAt, 5_000);
      const full = fullPathOf(t5);
      const others = replayable(t5);
      const direct = shortPath('profile:labels', t5, 'likely');
      return {
        id: 'fnd_tb0005',
        project_id: PROJECT,
        status: 'confirmed' as const,
        title: 'The Labels tab lists every label twice',
        severity: 'S3' as const,
        expected: 'Each label once.',
        actual: 'Every label row appears twice, one under the other.',
        reported_steps: 'Opened Settings, switched to the Labels tab.',
        symptom_check: 'Does the Labels tab show each label row twice?',
        screen_id: screenId('settings_labels'),
        reported_step_id: t5.stepId,
        reported_session_id: t5.sessionId,
        reported_at: f5At,
        dedupe_key: sha('settings|list|none|labels listed twice').slice(0, 16),
        dedupe_embedding: { table: 'vec_findings', rowid: 5, model: 'Xenova/multilingual-e5-small', dims: 384 },
        duplicate_of: null,
        evidence: [
          {
            kind: 'screenshot',
            image: images.get('settings_labels') as ImageRef,
            step_id: t5.stepId,
            caption: 'The Labels tab',
          },
        ],
        repro_path: full,
        repro_analysis: analysis(
          {
            layer: 'unexplained',
            verified: false,
            flaky: false,
            cause: null,
            short_path: full,
            full_path: full,
            hypotheses: [
              hyp(
                {
                  layer: 'direct',
                  rank: 1,
                  summary: 'Needs no history: open the Labels tab',
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                at,
                direct,
              ),
              ...others.slice(-2).map((step_id, i) =>
                hyp(
                  {
                    layer: 'recorded',
                    rank: i + 1,
                    summary:
                      i === 0
                        ? 'Visiting the profile first loads the labels once more'
                        : 'The earlier navigation registers a second listener',
                    causes: [{ step_id, reason: 'Loads settings data before the Labels tab' }],
                    status: 'not_reproduced',
                    attempts: 3,
                    reproduced: 0,
                  },
                  plus(at, 100_000 * (i + 1)),
                ),
              ),
              hyp(
                {
                  layer: 'inferred',
                  rank: 1,
                  summary: 'Switching tabs twice quickly renders the list twice',
                  setup: [
                    {
                      before_step_id: null,
                      action: {
                        kind: 'act',
                        instruction: 'Click the Profile tab and then the Labels tab within one second',
                        wait_ms: null,
                        scroll: null,
                      },
                    },
                  ],
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                plus(at, 300_000),
              ),
              hyp(
                {
                  layer: 'inferred',
                  rank: 2,
                  summary: 'A reload between Profile and Labels keeps the cached rows',
                  setup: [
                    { before_step_id: null, action: { kind: 'reload', instruction: 'Reload the page', wait_ms: null, scroll: null } },
                  ],
                  status: 'not_reproduced',
                  attempts: 3,
                  reproduced: 0,
                },
                plus(at, 400_000),
              ),
            ],
            note: 'Nothing shorter reproduced: the full recorded path stands',
          },
          at,
        ),
        repro_attempts: [],
        issue: null,
        history: [
          ev(f5At, null, 'suspect', 'agent'),
          ev(plus(f5At, 2000), 'suspect', 'repro_queued', 'control'),
          ev(plus(f5At, 60_000), 'repro_queued', 'repro_running', 'control'),
          ev(plus(f5At, 540_000), 'repro_running', 'reproduced', 'control', '3/3 attempts reproduced'),
          ev(confirmedAt, 'reproduced', 'confirmed', 'control', 'reproduced on a fresh app; no duplicate'),
        ],
        updated_at: plus(at, 600_000),
      } satisfies Finding;
    })(),
    (() => {
      // Confirmed before the repro cause analysis existed (or with it turned off): no analysis yet. The backfill
      // (`POST /projects/{id}/findings/analyze-repro`) picks it up; the dashboard shows "Not analysed yet".
      const confirmedAt = plus(f6At, 600_000);
      // A repro path as built before the analysis: no roles or marks.
      const path = fullPathOf(t6).map(({ role: _r, relevance: _v, reason: _w, ...s }) => s);
      return {
        id: 'fnd_tb0006',
        project_id: PROJECT,
        status: 'confirmed' as const,
        title: 'The Members page shows a pending invite twice',
        severity: 'S4' as const,
        expected: 'Each pending invite once.',
        actual: 'The newest pending invite is listed twice.',
        reported_steps: 'Opened Members after inviting a teammate.',
        symptom_check: 'Is the same pending invite listed twice on the Members page?',
        screen_id: screenId('members'),
        reported_step_id: t6.stepId,
        reported_session_id: t6.sessionId,
        reported_at: f6At,
        dedupe_key: sha('members|list|none|pending invite listed twice').slice(0, 16),
        dedupe_embedding: { table: 'vec_findings', rowid: 6, model: 'Xenova/multilingual-e5-small', dims: 384 },
        duplicate_of: null,
        evidence: [
          {
            kind: 'screenshot',
            image: images.get('members') as ImageRef,
            step_id: t6.stepId,
            caption: 'The Members page',
          },
        ],
        repro_path: path,
        repro_attempts: [],
        issue: null,
        history: [
          ev(f6At, null, 'suspect', 'agent'),
          ev(plus(f6At, 2000), 'suspect', 'repro_queued', 'control'),
          ev(plus(f6At, 60_000), 'repro_queued', 'repro_running', 'control'),
          ev(plus(f6At, 540_000), 'repro_running', 'reproduced', 'control', '3/3 attempts reproduced'),
          ev(confirmedAt, 'reproduced', 'confirmed', 'control', 'reproduced on a fresh app; no duplicate'),
        ],
        updated_at: confirmedAt,
      } satisfies Finding;
    })(),
  ];

  // ---------------- runs reports, claims, limits
  const runReport = (runId: string, outcome: string | null) => {
    const rs = steps.filter((s) => s.run_id === runId);
    const ru = usage.filter((u) => rs.some((s) => s.id === u.step_id));
    const sum = (src: 'brain' | 'vision') => {
      const xs = ru.filter((u) => u.source === src);
      return {
        input: xs.reduce((a, u) => a + u.input_tokens, 0),
        output: xs.reduce((a, u) => a + u.output_tokens, 0),
        cache_read: xs.reduce((a, u) => a + u.cache_read_tokens, 0),
        cache_write: xs.reduce((a, u) => a + u.cache_write_tokens, 0),
        calls: xs.length,
      };
    };
    const screenIds = new Set(rs.map((s) => s.screen_at_capture.screen_id));
    return {
      screens_discovered: rs.filter((s) => s.screen_at_capture.is_new).length,
      screens_visited: screenIds.size,
      flows_covered: flows.filter((f) => f.session_ids.some((sid) => rs.some((s) => s.session_id === sid))).length,
      steps: rs.length,
      findings_reported: findings.filter((f) => rs.some((s) => s.id === f.reported_step_id)).length,
      brain_tokens: sum('brain'),
      vision_tokens: sum('vision'),
      mission_outcome: outcome,
    };
  };
  (runs[0] as Run).report = runReport('run_tb0001', null);
  (runs[1] as Run).report = runReport(
    'run_tb0002',
    'Filtering by label returns no results for labels that exist on the board; sorting works.',
  );

  const claims: Claim[] = [
    {
      id: 'clm_tb0001',
      project_id: PROJECT,
      job_id: 'job_run1a',
      agent_id: 'agt_container1',
      area: 'settings',
      screen_ids: [screenId('settings_profile'), screenId('settings_labels')],
      created_at: sessionById('ses_run1a2').started_at,
      expires_at: plus(sessionById('ses_run1a2').started_at, 600000),
      released_at: plus(sessionById('ses_run1a2').started_at, 420000),
    },
    {
      id: 'clm_tb0002',
      project_id: PROJECT,
      job_id: 'job_run3a',
      agent_id: 'agt_container1',
      area: 'projects',
      screen_ids: [screenId('projects'), screenId('project_detail')],
      created_at: plus(iso(r3Start), 60000),
      expires_at: '2026-11-24T10:40:00.000Z',
      released_at: null,
    },
    {
      id: 'clm_tb0003',
      project_id: PROJECT,
      job_id: 'job_run3b',
      agent_id: 'agt_container2',
      area: 'members',
      screen_ids: [screenId('members'), screenId('member_invite')],
      created_at: plus(iso(r3Start), 62000),
      expires_at: '2026-11-24T10:40:00.000Z',
      released_at: null,
    },
  ];

  const limits: AccountLimitSample[] = [];
  let limN = 0;
  for (const [day, base] of [
    ['2026-11-20', 11],
    ['2026-11-21', 12],
    ['2026-11-24', 14],
  ] as const) {
    for (let h = 0; h < 3; h++) {
      const at = `${day}T${pad(9 + h * 2 + (day === '2026-11-21' ? 5 : 0), 2)}:00:00.000Z`;
      limits.push({
        id: `lim_tb${pad(++limN, 4)}`,
        at,
        source: h % 2 ? 'stream_rate_limit_event' : 'oauth_usage',
        five_hour_pct: day === '2026-11-20' ? null : 3 + h * 2,
        seven_day_pct: base + (h === 2 ? 1 : 0),
        five_hour_resets_at: day === '2026-11-20' ? null : `${day}T${pad(14 + (day === '2026-11-21' ? 5 : 0), 2)}:00:00.000Z`,
        seven_day_resets_at: '2026-11-26T00:00:00.000Z',
      });
    }
  }

  const project: ProjectConfig = {
    id: PROJECT,
    name: 'TaskBoard (sample)',
    target: { platform: 'web', start_command: 'npm start', ready: { kind: 'url', url: 'http://localhost:3000/' }, reset_command: null },
    pinning: { frozen_clock: '2026-01-15T09:00:00.000Z', data_seed: 'seed-42', expected_to_vary: ['relative timestamps in comments'] },
    github: { repo: 'example-org/taskboard', evidence_branch: 'rover-evidence', labels: ['rover'], token_ref: 'env:GITHUB_TOKEN' },
    known_limits: ['Password reset emails are not sent in demo mode.'],
    personas,
    vision_roles: { insight_endpoint_id: VEP, locate_endpoint_id: null },
    reserve_verification_slots: 1,
    verification_burst: 3,
    engine_lead_suspects_per_screen: 5,
    created_at: '2026-11-19T08:00:00.000Z',
  };

  // ---------------- settings: secrets, health, usage caps (static, matches the Settings design)
  const NOW = '2026-11-24T12:00:00.000Z';
  const secrets = [
    {
      name: 'OPENROUTER_API_KEY',
      kind: 'api_key',
      description: 'Cloud vision fallback',
      label: null,
      hint: '••••9f2c',
      mask_in_screenshots: true,
      created_at: '2026-11-12T09:00:00.000Z',
      updated_at: '2026-11-12T09:00:00.000Z',
      expires_at: null,
      used_by: [],
    },
    {
      name: 'GITHUB_TOKEN',
      kind: 'token',
      description: 'Issues and evidence branch',
      label: null,
      hint: '••••a71e',
      mask_in_screenshots: true,
      created_at: '2026-11-10T09:00:00.000Z',
      updated_at: '2026-11-10T09:00:00.000Z',
      expires_at: '2027-02-06T09:00:00.000Z',
      used_by: [{ ref: 'secret:GITHUB_TOKEN', path: `projects[${PROJECT}].github.token_ref`, label: 'GitHub · TaskBoard' }],
    },
    {
      name: 'CLAUDE_CODE_OAUTH_TOKEN',
      kind: 'token',
      description: 'claude setup-token',
      label: null,
      hint: '••••Qx0A',
      mask_in_screenshots: true,
      created_at: '2026-11-20T09:00:00.000Z',
      updated_at: '2026-11-20T09:00:00.000Z',
      expires_at: null,
      used_by: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', path: 'settings.brain.oauth_token_ref', label: 'Brain (Claude)' }],
    },
    {
      name: 'VLLM_API_KEY',
      kind: 'api_key',
      description: '',
      label: null,
      hint: 'local',
      mask_in_screenshots: true,
      created_at: '2026-11-19T09:00:00.000Z',
      updated_at: '2026-11-19T09:00:00.000Z',
      expires_at: null,
      used_by: [{ ref: 'secret:VLLM_API_KEY', path: `settings.vision_endpoints[${VEP}].api_key_ref`, label: 'Vision · local GPU' }],
    },
  ];
  const check = (c: Record<string, unknown>): Record<string, unknown> => ({
    checked_at: NOW,
    duration_ms: 40,
    metric: null,
    fix: null,
    ...c,
  });
  const healthChecks = [
    check({
      id: 'control',
      kind: 'control',
      name: 'Control',
      status: 'ok',
      detail: 'API, database, blob storage',
      metric: 'v0.1.0 · DB 42 MB · blobs 1.3 GB',
    }),
    check({
      id: `vision:${VEP}`,
      kind: 'vision',
      name: 'Vision · local GPU',
      status: 'ok',
      detail: `${VISION_MODEL} · instruct ✓ · context 24000 ✓`,
      metric: 'locate 1.9 s',
      duration_ms: 2100,
    }),
    check({ id: 'agents', kind: 'agents', name: 'Agents', status: 'ok', detail: '2 connected', metric: 'heartbeat < 2 s' }),
    check({
      id: 'brain',
      kind: 'brain',
      name: 'Claude token',
      status: 'warn',
      detail: 'secret:CLAUDE_CODE_OAUTH_TOKEN is not set; agents fall back to their own env',
      fix: 'claude setup-token   # then paste the token in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN',
    }),
    check({
      id: 'target:net:http://localhost:3000',
      kind: 'target',
      name: 'Target app · localhost:3000',
      status: 'ok',
      detail: 'answered 200',
      metric: '35 ms',
      source: { by: 'host', name: 'buildbox', at: '2026-11-24T11:59:48.000Z' },
      used_by: [{ project_id: PROJECT, name: 'TaskBoard' }],
    }),
    check({
      id: `github:${PROJECT}`,
      kind: 'github',
      name: 'GitHub',
      status: 'ok',
      detail: 'issues + evidence branch on example-org/taskboard',
      metric: 'token scope OK · expires in 74 days',
    }),
    check({
      id: 'embedder',
      kind: 'embedder',
      name: 'Embedder',
      status: 'ok',
      detail: 'Xenova/multilingual-e5-small (local)',
      metric: '12 ms / screen',
    }),
  ];
  const health = {
    checks: healthChecks,
    summary: {
      status: 'warn',
      ok: 6,
      warn: 1,
      fail: 0,
      problems: [{ check_id: 'brain', name: 'Claude token', status: 'warn', detail: String(healthChecks[3]!.detail) }],
      checked_at: NOW,
    },
    interval_ms: 60_000,
    running: false,
  };
  const capTrip = {
    id: 'cap_01JDQ0000000000000000000',
    cap: 'run_max_agent_hours',
    scope: 'run',
    run_id: runs[0]!.id,
    value: 2.01,
    limit: 2,
    action: 'stop_run',
    reason: 'run used 2.01 agent-hours (cap 2)',
    at: '2026-11-21T10:00:00.000Z',
    cleared_at: '2026-11-21T10:02:00.000Z',
  };
  const usageCaps = {
    state: 'ok',
    active: [],
    day: { start: '2026-11-24T00:00:00.000Z', agent_hours: 1.5, vision_calls: 412, claude_pct: 2 },
    account: { five_hour_pct: 12, seven_day_pct: 31, sampled_at: '2026-11-24T11:55:00.000Z' },
    runs: [],
    evaluated_at: NOW,
  };

  const bundle: FixtureBundle = FixtureBundleSchema.parse({
    project,
    agents,
    runs,
    jobs,
    sessions,
    steps,
    observations,
    derivations,
    screens,
    screen_members: members,
    transitions,
    flows,
    corrections,
    uncertain_pairs: uncertain,
    findings,
    claims,
    usage_records: usage,
    account_limits: limits,
  });
  const settingsFixtures = { secrets, health, usage_caps: usageCaps, usage_cap_events: [capTrip] };
  for (const key of Object.keys(SettingsFixtureFiles) as (keyof typeof SettingsFixtureFiles)[]) {
    writeFileSync(`${OUT}${key}.json`, `${JSON.stringify(SettingsFixtureFiles[key].parse(settingsFixtures[key]), null, 1)}\n`);
  }
  for (const key of Object.keys(FixtureFiles) as (keyof typeof FixtureFiles)[]) {
    writeFileSync(`${OUT}${key}.json`, `${JSON.stringify(bundle[key], null, 1)}\n`);
  }
  // ---------------- hosts: one healthy docker host running both agents, one degraded, one waiting to enroll
  const IMAGE = 'registry.example.com/taskboard-rover:1.4.0';
  const hostDoctor = (ranAt: string, imageOk: boolean) => ({
    ran_at: ranAt,
    status: imageOk ? ('ok' as const) : ('fail' as const),
    checks: [
      { check: 'Docker reachable', status: 'ok' as const, detail: 'Docker Engine 28.3 via /var/run/docker.sock', fix: null },
      imageOk
        ? { check: 'Agent image present', status: 'ok' as const, detail: IMAGE, fix: null }
        : {
            check: 'Agent image present',
            status: 'fail' as const,
            detail: `${IMAGE} is not on this host`,
            fix: 'Push the image to a registry this host can pull from, or run `docker pull` on the host.',
          },
      { check: 'Free disk', status: 'ok' as const, detail: '182 GB free', fix: null },
    ],
  });
  const hosts = [
    {
      id: 'hst_buildbox1',
      name: 'build-box-1',
      platform: 'docker',
      status: 'online',
      max_agents: 4,
      agents_running: 2,
      agent_ids: agents.map((a) => a.id),
      draining: false,
      agent_image: IMAGE,
      version: '0.1.0',
      hostname: 'build-box-1',
      last_seen_at: '2026-11-24T10:29:55.000Z',
      resources: {
        cpu_count: 16,
        cpu_load_pct: 38.5,
        mem_total_mb: 65_536,
        mem_used_mb: 21_340,
        disk_total_mb: 953_000,
        disk_free_mb: 186_400,
        measured_at: '2026-11-24T10:29:55.000Z',
      },
      docker: { reachable: true, version: '28.3.1', image_present: true, error: null },
      doctor: hostDoctor('2026-11-24T09:00:00.000Z', true),
      problem: null,
      update: null,
      created_at: '2026-11-19T07:50:00.000Z',
      join_expires_at: null,
      enrolled_at: '2026-11-19T07:52:00.000Z',
      revoked_at: null,
    },
    {
      id: 'hst_spare2',
      name: 'spare-box',
      platform: 'docker',
      status: 'degraded',
      max_agents: 2,
      agents_running: 0,
      agent_ids: [],
      draining: false,
      agent_image: IMAGE,
      version: '0.1.0',
      hostname: 'spare-box',
      last_seen_at: '2026-11-24T10:29:40.000Z',
      resources: {
        cpu_count: 8,
        cpu_load_pct: 4,
        mem_total_mb: 32_768,
        mem_used_mb: 3_100,
        disk_total_mb: 476_000,
        disk_free_mb: 301_000,
        measured_at: '2026-11-24T10:29:40.000Z',
      },
      docker: { reachable: true, version: '28.3.1', image_present: false, error: null },
      doctor: hostDoctor('2026-11-24T10:20:00.000Z', false),
      problem: {
        message: `agent image ${IMAGE} is not on this host`,
        fix: 'Push the image to a registry this host can pull from, or run `docker pull` on the host.',
      },
      update: null,
      created_at: '2026-11-24T10:15:00.000Z',
      join_expires_at: null,
      enrolled_at: '2026-11-24T10:18:00.000Z',
      revoked_at: null,
    },
    {
      id: 'hst_pending3',
      name: 'gpu-lab',
      platform: 'docker',
      status: 'pending',
      max_agents: 3,
      agents_running: 0,
      agent_ids: [],
      draining: false,
      agent_image: IMAGE,
      version: null,
      hostname: null,
      last_seen_at: null,
      resources: null,
      docker: null,
      doctor: null,
      problem: { message: 'waiting for the host to connect with its join token', fix: 'Run the command from "Add host" on the machine.' },
      update: null,
      created_at: '2026-11-24T10:25:00.000Z',
      join_expires_at: '2026-11-24T11:25:00.000Z',
      enrolled_at: null,
      revoked_at: null,
    },
  ];
  const hostFixtures = { hosts: HostFixtureFiles.hosts.parse(hosts) };
  for (const key of Object.keys(HostFixtureFiles) as (keyof typeof HostFixtureFiles)[]) {
    writeFileSync(`${OUT}${key}.json`, `${JSON.stringify(hostFixtures[key], null, 1)}\n`);
  }
  writeFileSync(
    `${OUT}README.md`,
    `# TaskBoard sample dataset (synthetic)\n\nGenerated by \`scripts/gen-fixtures.ts\` (\`pnpm gen\`). Do not edit by hand.\n\nA made-up task-tracker app explored by Rover: ${runs.length} runs, ${jobs.length} jobs, ${sessions.length} sessions, ${steps.length} steps, ${observations.length} observations, ${screens.length} screens, ${transitions.length} transitions, ${flows.length} flows, ${findings.length} findings (${findings.map((f) => f.status).join(', ')}), ${usage.length} usage records.\n\nImages in \`../blobs/<sha256>.png\` are generated placeholders (rectangles and labels), referenced by \`ImageRef.sha256\`. Each file validates against \`FixtureFiles[<name>]\` in \`src/fixtures.ts\`.\n`,
  );
  console.log(
    `steps=${steps.length} observations=${observations.length} screens=${screens.length} transitions=${transitions.length} flows=${flows.map((f) => f.times_covered).join('/')} usage=${usage.length} images=${images.size}`,
  );
}

main();
