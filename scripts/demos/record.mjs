// Records the README demo stills and clips from a running Rover QA stack (see docs/images/README.md).
// Each clip scene writes frames plus an ffconcat list (frame → duration) to $WORK/<clip>/; make-demos.sh encodes them.
// Stills go straight to $WORK/stills/. Usage: node scripts/demos/record.mjs <scene>...
// Scenes: live, stills, launch, agent, personas, queue, repro, usage, settings, themes, finding, issue.
// DEMO_FIXTURES=1 drives the dashboard's sample-data build instead (no login, no API calls, a built-in sample issue):
// a dry run that proves every scene still finds its buttons. Its frames are not for the README.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { issuePage, scrollToEvidence } from './issue-page.mjs';

const require = createRequire(fileURLToPath(new URL('../../packages/dashboard/package.json', import.meta.url)));
const { chromium } = require('@playwright/test');

const FIXTURES = process.env.DEMO_FIXTURES === '1';
const BASE = (process.env.ROVERQA_URL ?? (FIXTURES ? 'http://localhost:4179' : 'http://localhost:8640')).replace(/\/$/, '');
const PW = process.env.ROVERQA_ADMIN_PASSWORD;
const WORK = process.env.WORK ?? '/tmp/roverqa-demos';
const LIVE_MINUTES = Number(process.env.DEMO_LIVE_MINUTES ?? 8);
/** Seconds the `agent` scene watches the agent before it clicks around. */
const AGENT_SECONDS = Number(process.env.DEMO_AGENT_SECONDS ?? 12);
const W = 1600;
const H = 900;
const FPS = 30;
if (!PW && !FIXTURES) throw new Error('set ROVERQA_ADMIN_PASSWORD (or DEMO_FIXTURES=1 for a dry run on the sample data)');

// A drawn cursor (headless Chromium has none), no scrollbars or caret, and masked secret hints blurred too.
const CURSOR = `
  addEventListener('DOMContentLoaded', () => {
    const c = document.createElement('div');
    c.id = 'demo-cursor';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M3 2l7.5 19 2.6-7.9L21 10.5z" fill="#fff" stroke="#0E1014" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '-40px', top: '-40px', zIndex: 2147483647, pointerEvents: 'none',
      transformOrigin: '3px 2px', filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.5))' });
    document.documentElement.appendChild(c);
    const s = document.createElement('style');
    s.textContent = '::-webkit-scrollbar{display:none} *{scrollbar-width:none;caret-color:transparent} .secret-hint{filter:blur(5px)}';
    document.head.appendChild(s);
  });`;

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2); // ease in-out cubic

class Clip {
  constructor(name) {
    this.dir = `${WORK}/${name}`;
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.list = [];
    this.n = 0;
    this.x = W / 2;
    this.y = H / 2;
  }
  async shot(page, seconds) {
    const file = `${String(this.n++).padStart(5, '0')}.png`;
    await page.screenshot({ path: `${this.dir}/${file}`, caret: 'hide' });
    this.list.push([file, seconds]);
  }
  /** Video time = wall time: capture as fast as screenshots allow for `ms`. */
  async live(page, ms) {
    const end = Date.now() + ms;
    let t = Date.now();
    while (Date.now() < end) {
      await this.shot(page, 0);
      const now = Date.now();
      this.list.at(-1)[1] = Math.max(1 / FPS, (now - t) / 1000);
      t = now;
    }
  }
  /** One still frame shown for `ms`. */
  async hold(page, ms) {
    await this.shot(page, ms / 1000);
  }
  async cursorTo(page, x, y, ms = 700) {
    const steps = Math.max(2, Math.round((ms / 1000) * FPS));
    const [x0, y0] = [this.x, this.y];
    for (let i = 1; i <= steps; i++) {
      const e = ease(i / steps);
      this.x = x0 + (x - x0) * e;
      this.y = y0 + (y - y0) * e;
      await page.evaluate(
        ([cx, cy]) => {
          const c = document.getElementById('demo-cursor');
          if (c) Object.assign(c.style, { left: `${cx}px`, top: `${cy}px` });
        },
        [this.x, this.y],
      );
      await page.mouse.move(this.x, this.y);
      await this.shot(page, 1 / FPS);
    }
  }
  /** Moves the cursor onto an element (its centre, or `at` as fractions of its box) and holds there for `hold` ms. */
  async point(page, locator, { hold = 1000, ms = 700, at = [0.5, 0.5] } = {}) {
    const box = await visibleBox(locator);
    await this.cursorTo(page, box.x + box.width * at[0], box.y + Math.min(box.height * at[1], H - box.y - 20), ms);
    if (hold) await this.hold(page, hold);
  }
  /** dispatch: false shows the press only (e.g. a link that would leave the dashboard). */
  async click(page, locator, { after = 900, ms = 800, dispatch = true } = {}) {
    const box = await visibleBox(locator);
    await this.cursorTo(page, box.x + box.width / 2, box.y + box.height / 2, ms);
    await page.evaluate(() => (document.getElementById('demo-cursor').style.transform = 'scale(0.82)'));
    await this.shot(page, 0.1);
    if (dispatch) {
      await page.mouse.down();
      await page.mouse.up();
    }
    await page.evaluate(() => (document.getElementById('demo-cursor').style.transform = ''));
    await this.live(page, after);
  }
  async type(page, locator, text) {
    await this.click(page, locator, { after: 200 });
    for (const ch of text) {
      await page.keyboard.type(ch);
      await this.shot(page, 0.06);
    }
  }
  /** Scrolls the element's scroll container (or the page) by `dy` px, smoothly, one frame per step. */
  async scroll(page, locator, dy, ms = 1200) {
    const steps = Math.max(2, Math.round((ms / 1000) * FPS));
    const start = await locator.evaluate((el) => {
      let s = el;
      while (s && s !== document.body) {
        const o = getComputedStyle(s).overflowY;
        if ((o === 'auto' || o === 'scroll') && s.scrollHeight > s.clientHeight) break;
        s = s.parentElement;
      }
      window.__demoScroller = s && s !== document.body ? s : document.scrollingElement;
      return window.__demoScroller.scrollTop;
    });
    for (let i = 1; i <= steps; i++) {
      await page.evaluate((y) => window.__demoScroller.scrollTo(0, y), start + dy * ease(i / steps));
      await this.shot(page, 1 / FPS);
    }
  }
  done() {
    if (!this.list.length) throw new Error(`${this.dir}: no frames recorded`);
    const lines = ['ffconcat version 1.0'];
    for (const [f, d] of this.list) lines.push(`file ${f}`, `duration ${d.toFixed(4)}`);
    lines.push(`file ${this.list.at(-1)[0]}`); // the concat demuxer drops the last duration otherwise
    writeFileSync(`${this.dir}/frames.txt`, `${lines.join('\n')}\n`);
    const secs = this.list.reduce((a, [, d]) => a + d, 0);
    console.log(`${this.dir}: ${this.list.length} frames, ${secs.toFixed(1)} s`);
  }
}

/** The element's box once it is visible; fails naming the locator, so a changed UI is obvious. */
async function visibleBox(locator) {
  await locator.waitFor({ state: 'visible', timeout: 15_000 });
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`not visible: ${locator}`);
  return box;
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, colorScheme: 'dark' });
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
await ctx.addInitScript(CURSOR);
// Mission unless a scene picked another theme in this context.
await ctx.addInitScript(() => sessionStorage.getItem('demo.theme') || localStorage.setItem('roverqa.theme', 'mission'));

/** Signs in when control asks for the admin password; the sample-data build is always signed in. */
async function signIn(page) {
  await page.goto(`${BASE}/`);
  const pw = page.getByLabel('Admin password');
  const app = page.getByTestId('launch-button').or(page.getByTestId('create-project'));
  await pw.or(app).first().waitFor({ timeout: 30_000 });
  if (await pw.isVisible()) {
    if (!PW) throw new Error('control asks for a password: set ROVERQA_ADMIN_PASSWORD');
    await pw.fill(PW);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await app.first().waitFor({ timeout: 30_000 });
  }
  await page.waitForLoadState('networkidle');
}
const settle = (page, ms = 1500) => page.waitForLoadState('networkidle').then(() => page.waitForTimeout(ms));

/** Runs the health checks until none fails (a hosted vision model can answer 429 now and then), up to 6 tries. */
async function greenHealth(p) {
  if (FIXTURES) return;
  for (let i = 0; i < 6; i++) {
    const r = await (await p.request.post(`${BASE}/api/v1/health/run`, { data: {} })).json();
    const bad = r.checks.filter((x) => x.status === 'fail' || x.status === 'warn');
    if (!bad.length) return;
    console.log(`health: ${bad.map((x) => x.name).join(', ')} not ok, retrying`);
    await p.waitForTimeout(10_000);
  }
}

/** A finding row on the open Findings page, preferring one that contains `prefer` (a selector); null when the list is empty. */
async function findingRow(p, prefer) {
  const rows = p.locator('.finding-row');
  await rows
    .first()
    .waitFor({ timeout: 10_000 })
    .catch(() => {});
  if (!(await rows.count())) return null;
  if (prefer) {
    const preferred = rows.filter({ has: p.locator(prefer) });
    if (await preferred.count()) return preferred.first();
  }
  return rows.first();
}

const page = await ctx.newPage();
await signIn(page);
mkdirSync(`${WORK}/stills`, { recursive: true });
const still = (p, name) => p.screenshot({ path: `${WORK}/stills/${name}.png`, caret: 'hide' });

const scenes = {
  // While a run explores: the live feed (a frame each time the feed changes) and the map (a frame every 20 s).
  async live() {
    const feed = new Clip('live-feed');
    const map = new Clip('map-grows');
    const mapPage = await ctx.newPage();
    await page.goto(`${BASE}/live`);
    await settle(page);
    let lastSig = '';
    let lastMap = 0;
    const end = Date.now() + LIVE_MINUTES * 60_000;
    while (Date.now() < end) {
      const sig = await page.evaluate(() => {
        const list = document.querySelector('[data-testid="step-list"]');
        const img = document.querySelector('[data-testid="shot-card"] img');
        const clone = list?.cloneNode(true);
        for (const t of clone?.querySelectorAll('.step-time') ?? []) t.remove();
        return `${clone?.textContent ?? ''}|${img?.getAttribute('src') ?? ''}`;
      });
      if (sig !== lastSig) {
        lastSig = sig;
        await page.waitForTimeout(400); // let the screenshot image decode
        await feed.hold(page, 900);
      }
      if (Date.now() - lastMap > 20_000) {
        lastMap = Date.now();
        await mapPage.goto(`${BASE}/map`);
        await settle(mapPage, 2500);
        await map.hold(mapPage, 500);
      }
      await page.waitForTimeout(1000);
    }
    feed.done();
    map.done();
    await mapPage.close();
  },

  // Map, a finding (a filed one if there is one) and Settings › Health.
  async stills() {
    await greenHealth(page);
    await page.goto(`${BASE}/map`);
    await settle(page, 3000);
    await still(page, 'map');
    await page.goto(`${BASE}/findings?group=filed`);
    let row = await findingRow(page);
    if (!row) {
      await page.goto(`${BASE}/findings`);
      row = await findingRow(page);
    }
    if (row) await row.click();
    await settle(page, 2500);
    await still(page, 'findings');
    await page.goto(`${BASE}/settings/health`);
    await settle(page, 3000);
    await still(page, 'settings-health');
  },

  // Launch button → the Launch sheet (what, who, where with the slot squares) → Launch → the run on the Runs page.
  async launch() {
    const c = new Clip('launch');
    await page.goto(`${BASE}/`);
    await settle(page, 2000);
    await c.hold(page, 1200);
    await c.click(page, page.getByTestId('launch-button'), { after: 1200 });
    const sheet = page.getByTestId('launch-sheet');
    await c.type(
      page,
      sheet.getByLabel('What should Rover do?'),
      process.env.DEMO_MISSION ?? 'Create a task, then find it again with search',
    );
    await c.live(page, 700);
    // Who: tick a second persona when there is one, so the sheet shows two agents and their slots.
    const off = sheet.getByTestId('launch-who').locator('.who-row:not(.on) input[type="checkbox"]');
    if (await off.count()) await c.click(page, off.first(), { after: 900 });
    await c.point(page, sheet.getByTestId('launch-where'), { hold: 1800, at: [0.5, 0.3] });
    await still(page, 'launch');
    await c.click(page, sheet.getByTestId('launch-submit'), { after: 2500 });
    await c.point(page, page.getByTestId('runs-table').locator('tbody tr').first(), { hold: 1500, at: [0.3, 0.5] });
    c.done();
  },

  // The Live feed of one agent: in App inside the agent, the screenshots are the app running in that agent's container.
  async agent() {
    const c = new Clip('agent');
    await page.goto(`${BASE}/live`);
    await settle(page, 2000);
    const want = process.env.DEMO_AGENT;
    // The agent chips: the first row of chips on the page, minus "+N offline" and "Follow live".
    const chips = page
      .locator('.chips')
      .first()
      .getByRole('button')
      .filter({ hasNotText: /offline|Follow live/ });
    const chip = want ? chips.filter({ hasText: want }).first() : chips.filter({ hasNotText: 'Repro' }).first();
    await c.click(page, chip, { after: 1200 });
    await c.live(page, AGENT_SECONDS * 1000);
    await still(page, 'agent-view');
    await c.click(page, page.getByTestId('shot-view-after'), { after: 1400 });
    await c.click(page, page.getByTestId('shot-view-action'), { after: 900 });
    const older = page.getByTestId('step-list').getByTestId('step-head').nth(2);
    if (await older.count()) {
      await c.click(page, older, { after: 1500 });
      const follow = page.getByRole('button', { name: 'Follow live' });
      if (await follow.count()) await c.click(page, follow, { after: 2500 });
    }
    c.done();
  },

  // Personas: cards with avatars and habit chips, then one persona's edit sheet (closed without saving).
  async personas() {
    const c = new Clip('personas');
    await page.goto(`${BASE}/personas`);
    await settle(page, 2000);
    await c.hold(page, 1500);
    await still(page, 'personas');
    const cards = page.locator('[data-testid^="persona-card-"]');
    const withHabits = cards.filter({ has: page.getByTestId('persona-habit') });
    const card = (await withHabits.count()) ? withHabits.first() : cards.first();
    await c.point(page, card.locator('.avatar').first(), { hold: 900 });
    if (await card.getByTestId('persona-habit').count()) await c.point(page, card.getByTestId('persona-habit').first(), { hold: 1200 });
    await c.click(page, card.getByRole('button', { name: 'Edit', exact: true }), { after: 1800 });
    await c.point(page, page.getByTestId('persona-sheet').locator('.persona-pictures'), { hold: 1500 });
    await page.keyboard.press('Escape');
    await c.live(page, 900);
    c.done();
  },

  // Queue: running findings first, then the queue in order; Watch live opens the Live feed on that agent.
  async queue() {
    const c = new Clip('queue');
    await page.goto(`${BASE}/queue`);
    await settle(page, 2000);
    await c.hold(page, 1500);
    await still(page, 'queue');
    for (const row of (await page.getByTestId('queue-row').all()).slice(0, 4)) {
      await c.point(page, row, { hold: 600, at: [0.3, 0.5], ms: 500 });
    }
    const running = page.getByTestId('queue-running').getByTestId('watch-live');
    const watch = (await running.count()) ? running.first() : page.getByTestId('watch-live').first();
    await c.click(page, watch, { after: 3000 });
    c.done();
  },

  // A confirmed finding: the layer badge and the direct path first, the full path collapsed under it, then opened.
  async repro() {
    const c = new Clip('repro');
    await page.goto(`${BASE}/findings`);
    await settle(page, 1500);
    await c.hold(page, 900);
    await c.click(page, page.getByRole('button', { name: /^Confirmed \d/ }), { after: 900 });
    // Prefer a finding whose repro needed a recorded or inferred cause: it shows the layers best.
    const row = await findingRow(page, '[data-testid="repro-badge"]:is([data-layer="recorded"], [data-layer="inferred"])');
    if (!row) throw new Error('no confirmed finding yet');
    await c.click(page, row, { after: 1800 });
    const detail = page.getByTestId('finding-detail');
    await c.point(page, detail.getByTestId('repro-badge').first(), { hold: 1500 });
    await still(page, 'finding-repro');
    const step = detail.getByTestId('evidence-step').first();
    if (await step.count()) {
      await c.scroll(page, step, 700, 1500);
      await c.hold(page, 1000);
    }
    const full = detail.getByTestId('full-path-summary');
    await c.click(page, full, { after: 1500 });
    await c.scroll(page, full, 600, 1500);
    await c.hold(page, 1500);
    c.done();
  },

  // Usage: account limits, Rover's share with its list price, the burn rate forecast; 7 days, then 30 days.
  async usage() {
    const c = new Clip('usage');
    await page.goto(`${BASE}/usage`);
    await settle(page, 2500);
    await c.hold(page, 1500);
    await still(page, 'usage');
    await c.point(page, page.getByTestId('chart-share'), { hold: 1200, at: [0.9, 0.08] });
    await c.point(page, page.getByTestId('chart-burn'), { hold: 1500, at: [0.7, 0.45] });
    await c.click(page, page.getByRole('button', { name: '30 days', exact: true }), { after: 2000 });
    await c.point(page, page.getByTestId('chart-persona'), { hold: 1500, at: [0.5, 0.5] });
    c.done();
  },

  // Settings › Health all green, then Agents & hosts → Add host → join command → Copy.
  async settings() {
    // The join token in the dialog is real: show a placeholder instead.
    await page.route('**/api/v1/hosts', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const res = await route.fetch();
      const body = await res.text();
      const json = JSON.parse(body);
      const fake = 'rqj_demo0000000000000000000000000000';
      const secret = json.token ?? json.join_token ?? json.secret;
      let out = body;
      if (secret) out = out.split(secret).join(fake);
      out = out.replace(/(ROVERQA_JOIN_TOKEN[=' ]+)[A-Za-z0-9_\-.]+/g, `$1${fake}`);
      await route.fulfill({ response: res, body: out });
    });
    await greenHealth(page);
    const c = new Clip('settings');
    await page.goto(`${BASE}/settings/health`);
    await settle(page, 3000);
    await c.hold(page, 2200);
    await c.click(page, page.getByTestId('settings-nav').getByRole('link', { name: /Agents & hosts/ }), { after: 1200 });
    await c.click(page, page.getByRole('button', { name: /Add host/ }), { after: 700 });
    await c.type(page, page.getByLabel('Host name'), 'gpu-box-2');
    await c.click(page, page.getByRole('button', { name: 'Create join token' }), { after: 1400 });
    await c.click(page, page.getByTestId('add-host').getByRole('button', { name: 'Copy' }).first(), { after: 1500 });
    await c.hold(page, 600);
    c.done();
    // Remove the demo host again.
    await page.getByTestId('add-host').getByRole('button', { name: 'Cancel' }).click();
    await page.unroute('**/api/v1/hosts');
  },

  // Settings › Appearance: Mission → Mars → Signal → Terrain, then the Overview in Terrain. Plus the 2×2 still.
  async themes() {
    const c = new Clip('themes');
    await page.goto(`${BASE}/settings/appearance`);
    await settle(page, 1500);
    await c.hold(page, 900);
    for (const name of ['Mars', 'Signal', 'Terrain']) {
      await c.click(page, page.getByTestId('theme-card').filter({ hasText: name }), { after: 1400, ms: 650 });
    }
    await c.click(page, page.getByRole('link', { name: 'Overview', exact: true }), { after: 2000 });
    c.done();
    await page.evaluate(() => localStorage.setItem('roverqa.theme', 'mission'));
    await themesStill();
  },

  // Findings: a filed finding (its lifecycle and issue link) → its GitHub issue (rendered by issue-page.mjs).
  async finding() {
    const c = new Clip('finding-to-issue');
    await page.goto(`${BASE}/findings`);
    await settle(page, 2000);
    await c.hold(page, 900);
    await c.click(page, page.getByRole('button', { name: /^Filed \d/ }), { after: 900 });
    const row = await findingRow(page);
    if (!row) throw new Error('no filed finding yet');
    await c.click(page, row, { after: 1500 });
    const detail = page.getByTestId('finding-detail');
    for (const target of [detail.getByTestId('lifecycle'), detail.getByTestId('finding-issue-link')]) {
      if (await target.count()) await c.point(page, target.first(), { hold: 1100 });
    }
    const open = detail.getByTestId('open-issue').or(detail.getByTestId('finding-issue-link')).first();
    await c.click(page, open, { after: 300, dispatch: false });
    const gh = await ctx.newPage();
    await gh.setContent(issuePage());
    await gh.waitForTimeout(800);
    await c.hold(gh, 1600);
    await scrollToEvidence(gh, { smooth: true, frame: () => c.shot(gh, 1 / FPS) });
    await gh.waitForTimeout(300);
    await c.hold(gh, 2800);
    c.done();
    await gh.close();
  },

  async issue() {
    const gh = await ctx.newPage();
    await gh.setContent(issuePage());
    await gh.waitForTimeout(800);
    await scrollToEvidence(gh);
    await gh.waitForTimeout(400);
    await still(gh, 'issue');
    await gh.close();
  },
};

// The four themes side by side: the Overview in each, 2×2, labelled.
async function themesStill() {
  const shots = [];
  for (const id of ['mission', 'mars', 'signal', 'terrain']) {
    await page.evaluate((t) => {
      localStorage.setItem('roverqa.theme', t);
      sessionStorage.setItem('demo.theme', t);
    }, id);
    await page.goto(`${BASE}/`);
    await settle(page, 2500);
    shots.push([id, (await page.screenshot({ caret: 'hide' })).toString('base64')]);
  }
  await page.evaluate(() => {
    localStorage.setItem('roverqa.theme', 'mission');
    sessionStorage.removeItem('demo.theme');
  });
  const tiles = shots
    .map(
      ([id, b64]) =>
        `<figure><img src="data:image/png;base64,${b64}"><figcaption>${id[0].toUpperCase() + id.slice(1)}</figcaption></figure>`,
    )
    .join('');
  const p = await ctx.newPage();
  await p.setContent(`<!doctype html><style>
    body{margin:0;width:${W}px;height:${H}px;background:#0B0D11;display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:16px;box-sizing:border-box}
    figure{margin:0;position:relative;border-radius:10px;overflow:hidden;border:1px solid #2A2F3A}
    img{width:100%;height:100%;object-fit:cover;display:block}
    figcaption{position:absolute;left:12px;bottom:12px;padding:4px 12px;border-radius:999px;background:rgba(14,16,20,.85);
      color:#E7E9EE;font:600 16px system-ui,sans-serif;border:1px solid #2A2F3A}
  </style>${tiles}`);
  await p.waitForTimeout(500);
  await still(p, 'appearance-themes');
  await p.close();
}

for (const s of process.argv.slice(2)) {
  if (!scenes[s]) throw new Error(`unknown scene ${s}: ${Object.keys(scenes).join(', ')}`);
  console.log(`scene ${s}`);
  await scenes[s]();
}
await browser.close();
