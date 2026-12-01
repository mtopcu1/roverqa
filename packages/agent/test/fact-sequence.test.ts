// An action fact carries the whole act (`action.sequence`), and a replay of it performs every input in order.
// "Select Done in the status dropdown" is a click on the dropdown, then a click on the option: a replay of the last
// click alone clicks into a closed dropdown. Facts on a real page (Chromium), located by content description.
import { factReplayActions, type ReproStep, type SubStep } from '@roverqa/shared';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { factAction, type ReplayDriver, SharedHands } from '../src/hands/index.js';
import { performOnPage } from '../src/hands/recorded.js';
import { newVisionStats } from '../src/hands/vision-guard.js';
import { credentialHands } from '../src/masking/index.js';
import { performStep } from '../src/repro/step.js';
import { hasChromium } from './helpers/chromium.js';

const sub = (index: number, over: Partial<SubStep>): SubStep => ({
  index,
  kind: 'action',
  status: 'finished',
  started_at: '2026-12-01T10:00:00.000Z',
  duration_ms: 50,
  thought: null,
  output: null,
  yaml_flow: null,
  screenshot: null,
  observation_id: null,
  locate_prompt: null,
  center: null,
  rect: null,
  action_type: 'Tap',
  typed_text: null,
  key_name: null,
  scroll: null,
  tokens: null,
  error: null,
  ...over,
});
const plan = (index: number): SubStep => sub(index, { kind: 'plan', action_type: null });

/** Midscene's sub-steps for "select Done in the status dropdown": plan, tap the dropdown, re-plan, tap the option. */
const SELECT = [
  plan(0),
  sub(1, { locate_prompt: 'the status dropdown', center: [100, 30] }),
  plan(2),
  sub(3, { locate_prompt: "the option 'Done' in the open status dropdown", center: [100, 80] }),
];
/** "Type the email": a tap on the field, then an Input that names no field (it types into the focused one). */
const TYPE_EMAIL = [
  sub(0, { locate_prompt: 'the Email field', center: [100, 200] }),
  sub(1, { action_type: 'Input', typed_text: '{{cred:email}}' }),
];

describe('the fact keeps every input of the act', () => {
  it('a two-click select lists both clicks in order; the action is the last one', () => {
    const a = factAction('select Done in the status dropdown', null, SELECT);
    expect(a).toMatchObject({ kind: 'click', target: "the option 'Done' in the open status dropdown" });
    expect(a.sequence?.map((s) => [s.kind, s.target])).toEqual([
      ['click', 'the status dropdown'],
      ['click', "the option 'Done' in the open status dropdown"],
    ]);
  });

  it('an Input after a Tap still names the field, in the action and in the sequence', () => {
    const a = factAction('type the email', null, TYPE_EMAIL);
    expect(a).toMatchObject({ kind: 'type', target: 'the Email field', input: { text: '{{cred:email}}' }, credential_refs: ['email'] });
    expect(a.sequence).toEqual([
      { kind: 'click', target: 'the Email field', input: { text: null, key: null, scroll: null }, credential_refs: [] },
      { kind: 'type', target: 'the Email field', input: { text: '{{cred:email}}', key: null, scroll: null }, credential_refs: ['email'] },
    ]);
  });

  it("a retried act's sequence is the final try's inputs only; a browser action is one input; nothing done, no sequence", () => {
    const retried = [...SELECT, ...SELECT.map((s) => ({ ...s, index: s.index + SELECT.length }))];
    expect(factAction('select Done', null, retried, SELECT.length).sequence).toHaveLength(2);
    expect(factAction('go back', 'back', [sub(0, { action_type: 'GoBack' })]).sequence?.map((s) => s.kind)).toEqual(['browser_back']);
    expect(factAction('click', null, [plan(0)]).sequence).toBeUndefined();
  });
});

const PAGE = `<body style="margin:0">
  <button id="status" style="position:absolute;left:20px;top:10px;width:160px;height:40px">Status: To do</button>
  <div id="menu" style="display:none;position:absolute;left:20px;top:60px;width:160px;background:#eee">
    <div id="done" style="height:40px">Done</div>
  </div>
  <input id="email" style="position:absolute;left:20px;top:180px;width:200px;height:30px">
  <script>
    const menu = document.getElementById('menu');
    document.getElementById('status').addEventListener('click', () => { menu.style.display = 'block'; });
    document.getElementById('done').addEventListener('click', () => {
      document.getElementById('status').textContent = 'Status: Done';
      menu.style.display = 'none';
    });
  </script></body>`;

/** What the vision locate would find: a content description to an element, only while it is visible. */
const TARGETS: Record<string, string> = {
  'the status dropdown': '#status',
  "the option 'Done' in the open status dropdown": '#done',
  'the Email field': '#email',
};

/** A browser port on a real page whose locate finds visible elements by their description. */
class PagePort implements ReplayDriver {
  readonly viewport = { width: 800, height: 600 };
  constructor(readonly page: Page) {}
  screenshot() {
    return this.page.screenshot();
  }
  async act(): Promise<never> {
    throw new Error('no AI step expected');
  }
  async replay(): Promise<never> {
    throw new Error('no flow expected');
  }
  async locate(prompt: string) {
    const sel = TARGETS[prompt];
    if (!sel || !(await this.page.locator(sel).isVisible())) return null;
    const b = (await this.page.locator(sel).boundingBox())!;
    return {
      center: [Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2)] as [number, number],
      rect: { left: b.x, top: b.y, width: b.width, height: b.height },
    };
  }
  async hoverAt() {}
  async parkPointer() {}
  async scroll() {}
  stats() {
    return newVisionStats();
  }
  async close() {}
  perform(a: Parameters<ReplayDriver['perform']>[0]) {
    return performOnPage(this.page, a);
  }
}

const step = (instruction: string, actions: ReproStep['actions']): ReproStep => ({
  instruction,
  transition_id: null,
  expected_screen_id: null,
  trigger: true,
  actions,
});

describe.skipIf(!hasChromium)('a replay of the fact performs the whole sequence', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(PAGE);
  });
  afterEach(async () => {
    await page.close();
  });

  const replay = (s: ReproStep) => {
    const h = new SharedHands({ port: credentialHands(new PagePort(page), []), graceMs: 300, settleMs: 50 });
    return performStep(h, s, { ai: false, actMs: 10_000, graceMs: 300, now: () => Date.now() });
  };

  it('a two-click select opens the dropdown, then picks the option', async () => {
    const a = factAction('select Done in the status dropdown', null, SELECT);
    const r = await replay(step('select Done in the status dropdown', factReplayActions(a)!));
    expect(r.ok).toBe(true);
    expect(await page.textContent('#status')).toBe('Status: Done');
    expect(r.act.substeps.map((s) => s.locate_prompt)).toEqual(['the status dropdown', "the option 'Done' in the open status dropdown"]);
  });

  it('the last click alone (a fact without a sequence) finds no option in the closed dropdown', async () => {
    const { sequence: _s, ...older } = factAction('select Done in the status dropdown', null, SELECT);
    const r = await replay(step('select Done in the status dropdown', factReplayActions(older)!));
    expect(r.ok).toBe(false);
    expect(await page.textContent('#status')).toBe('Status: To do');
  });

  it('a typed field is clicked, then typed into', async () => {
    const a = factAction('type the email', null, [TYPE_EMAIL[0]!, { ...TYPE_EMAIL[1]!, typed_text: 'ada@example.com' }]);
    const r = await replay(step('type the email', factReplayActions(a)!));
    expect(r.ok).toBe(true);
    expect(await page.inputValue('#email')).toBe('ada@example.com');
  });
});
