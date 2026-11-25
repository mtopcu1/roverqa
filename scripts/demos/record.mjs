// Records the README demo stills and clips from a running Rover QA stack (see docs/images/README.md).
// Each scene writes frames plus an ffconcat list (frame → duration) to $WORK/<scene>/; make-demos.sh encodes them.
// Stills go straight to $WORK/stills/. Usage: node scripts/demos/record.mjs <scene>...
// Scenes: live (feed + map time-lapse while a run explores), stills, settings, themes, finding, issue.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { issuePage, scrollToEvidence } from './issue-page.mjs';

const require = createRequire(fileURLToPath(new URL('../../packages/dashboard/package.json', import.meta.url)));
const { chromium } = require('@playwright/test');

const BASE = (process.env.ROVERQA_URL ?? 'http://localhost:8640').replace(/\/$/, '');
const PW = process.env.ROVERQA_ADMIN_PASSWORD;
const WORK = process.env.WORK ?? '/tmp/roverqa-demos';
const LIVE_MINUTES = Number(process.env.DEMO_LIVE_MINUTES ?? 8);
const W = 1600;
const H = 900;
const FPS = 30;
if (!PW) throw new Error('set ROVERQA_ADMIN_PASSWORD');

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
      const t = i / steps;
      const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2; // ease in-out cubic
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
  /** dispatch: false shows the press only (e.g. a link that would leave the dashboard). */
  async click(page, locator, { after = 900, ms = 800, dispatch = true } = {}) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`not visible: ${locator}`);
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
      await this.shot(page, 0.07);
    }
  }
  done() {
    const lines = ['ffconcat version 1.0'];
    for (const [f, d] of this.list) lines.push(`file ${f}`, `duration ${d.toFixed(4)}`);
    lines.push(`file ${this.list.at(-1)[0]}`); // the concat demuxer drops the last duration otherwise
    writeFileSync(`${this.dir}/frames.txt`, `${lines.join('\n')}\n`);
    const secs = this.list.reduce((a, [, d]) => a + d, 0);
    console.log(`${this.dir}: ${this.list.length} frames, ${secs.toFixed(1)} s`);
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, colorScheme: 'dark' });
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
await ctx.addInitScript(CURSOR);
// Mission unless a scene picked another theme in this context.
await ctx.addInitScript(() => sessionStorage.getItem('demo.theme') || localStorage.setItem('roverqa.theme', 'mission'));

async function signIn(page) {
  await page.goto(`${BASE}/`);
  await page.getByLabel('Admin password').fill(PW);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForLoadState('networkidle');
}
const api = async (page, path) => (await page.request.get(`${BASE}/api/v1${path}`)).json();
const settle = (page, ms = 1500) => page.waitForLoadState('networkidle').then(() => page.waitForTimeout(ms));

/** Runs the health checks until none fails (a hosted vision model can answer 429 now and then), up to 6 tries. */
async function greenHealth(p) {
  for (let i = 0; i < 6; i++) {
    const r = await (await p.request.post(`${BASE}/api/v1/health/run`, { data: {} })).json();
    const bad = r.checks.filter((x) => x.status === 'fail' || x.status === 'warn');
    if (!bad.length) return;
    console.log(`health: ${bad.map((x) => x.name).join(', ')} not ok, retrying`);
    await p.waitForTimeout(10_000);
  }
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
        const img = document.querySelector('.shot img');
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

  async stills() {
    await greenHealth(page);
    await page.goto(`${BASE}/map`);
    await settle(page, 3000);
    await still(page, 'map');
    const findings = (await api(page, `/projects/${(await api(page, '/projects'))[0].id}/findings`)).items ?? [];
    const pick = findings.find((f) => f.status === 'filed') ?? findings[0];
    await page.goto(`${BASE}/findings${pick ? `/${pick.id}` : ''}`);
    await settle(page, 2500);
    await still(page, 'findings');
    await page.goto(`${BASE}/settings/health`);
    await settle(page, 3000);
    await still(page, 'settings-health');
    await themesStill();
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
    await c.click(page, page.getByRole('link', { name: /Agents & hosts/ }), { after: 1200 });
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

  // Settings › Appearance: Mission → Mars → Signal → Terrain.
  async themes() {
    const c = new Clip('themes');
    await page.goto(`${BASE}/settings/appearance`);
    await settle(page, 1500);
    await c.hold(page, 900);
    for (const name of ['Mars', 'Signal', 'Terrain']) {
      const card = page.getByTestId('theme-card').filter({ hasText: name });
      await c.click(page, card.locator('.theme-preview, svg, div').first(), { after: 1400, ms: 650 });
    }
    await c.hold(page, 700);
    c.done();
    await page.evaluate(() => localStorage.setItem('roverqa.theme', 'mission'));
  },

  // Findings: a confirmed finding (3/3 repros) → its GitHub issue (rendered by issue-page.mjs from DEMO_ISSUE_URL).
  async finding() {
    const projectId = (await api(page, '/projects'))[0].id;
    const items = (await api(page, `/projects/${projectId}/findings`)).items ?? [];
    const f = items.find((x) => x.status === 'filed');
    if (!f) throw new Error('no filed finding yet');
    const c = new Clip('finding-to-issue');
    await page.goto(`${BASE}/findings`);
    await settle(page, 2000);
    await c.hold(page, 900);
    await c.click(page, page.getByRole('button', { name: /^Filed/ }), { after: 900 });
    await c.click(page, page.getByText(f.title, { exact: false }).first(), { after: 1500 });
    for (const label of [/^Repro \d/, /GitHub issue #/]) {
      const b = await page.getByText(label).first().boundingBox();
      if (b) {
        await c.cursorTo(page, b.x + b.width / 2, b.y + b.height / 2, 700);
        await c.hold(page, 1100);
      }
    }
    await c.click(page, page.getByText(/^Open issue #/).first(), { after: 300, dispatch: false });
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
