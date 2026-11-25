import { ScreenDescription } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSymptom, deepLocate, needsDeepLocate, pickGreyZone, symptomPrompt } from '../src/vision/checks.js';
import { VisionClient } from '../src/vision/client.js';
import {
  canonicalText,
  cleanElements,
  describePrompt,
  describeScreen,
  identityKey,
  normaliseOverlay,
  normaliseTitle,
  parseDescription,
  parseElements,
  repairTruncatedJson,
} from '../src/vision/describe.js';
import { SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision().start();
});
afterAll(() => vision.stop());

describe('screen description', () => {
  it('coerces messy model output into a valid ScreenDescription', () => {
    const { description, parsed } = parseDescription(
      'Sure! ```json\n{"app_area":"Settings","screen_kind":"Wizard Step","title":"null","overlay":"none","regions":["a","b","c","d","e","f","g"],"primary_controls":[],"anomalies":[""],"scrollable":{"vertical":"true"}}\n```',
    );
    expect(parsed).toBe(true);
    expect(ScreenDescription.parse(description)).toEqual(description);
    expect(description.screen_kind).toBe('wizard-step');
    expect(description.title).toBeNull();
    expect(description.overlay).toBeNull();
    expect(description.regions).toHaveLength(6);
    expect(description.anomalies).toEqual([]);
    expect(description.scrollable).toEqual({ vertical: true, horizontal: false });
  });

  it('falls back to safe defaults when the reply is not JSON', () => {
    const { description, parsed } = parseDescription('I cannot see anything');
    expect(parsed).toBe(false);
    expect(description.app_area).toBe('unknown');
    expect(description.screen_kind).toBe('other');
  });

  it('normalises volatile title content before embedding', () => {
    expect(normaliseTitle('November 2026')).toBe('#');
    expect(normaliseTitle('Chat "hello world" (3)')).toBe('Chat "…" (#)');
    const d = parseDescription(JSON.stringify(CANNED_DESCRIPTION)).description;
    expect(canonicalText(d)).toBe(
      'area: tasks; kind: list; title: all tasks (#); nav: tasks; overlay: none; regions: header, left sidebar, main list',
    );
    expect(identityKey(d)).toEqual({ area: 'tasks', kind: 'list', overlay: null });
  });

  it('describes with ONE image per call at temperature 0, with the map vocabulary', async () => {
    const client = new VisionClient(visionEndpoint(vision.url));
    const r = await describeScreen(client, SCREENS.list, { vocabulary: ['Tasks', 'Settings'] });
    expect(r.description.app_area).toBe('Tasks');
    expect(r.description.more_content.below).toBe(true);
    const req = vision.requests.at(-1)!;
    expect(req.images).toBe(1);
    expect(req.temperature).toBe(0);
    expect(req.prompt).toContain('Known app areas');
    expect(req.prompt).toContain('scrollable');
    expect(req.body.messages).toHaveLength(1);
  });
});

describe('single-image checks', () => {
  const client = () => new VisionClient(visionEndpoint(vision.url));

  it('answers symptom checks on a crop', async () => {
    const r = await checkSymptom(client(), SCREENS.list, 'Is there an error banner?', { left: 0, top: 0, width: 50, height: 50 });
    expect(r.answer).toBe('yes');
    expect(vision.requests.at(-1)!.images).toBe(1);
  });

  it('asks for what is visible before the answer, and says a wrong-looking screen can still be a "yes"', () => {
    const p = symptomPrompt('Does the footer read "Showing 1-6 of 5"?');
    expect(p.indexOf('"explanation"')).toBeLessThan(p.indexOf('"answer"'));
    expect(p).toMatch(/even if that looks wrong or like a bug/);
  });

  it('picks a grey-zone candidate or none', async () => {
    const cands = [{ screen_id: 'scr_aaaa0001', name: 'Tasks', canonical_text: 'area: tasks' }];
    expect((await pickGreyZone(client(), SCREENS.list, cands)).choice).toBe('scr_aaaa0001');
    vision.responder = () => '{"choice": 0}';
    expect((await pickGreyZone(client(), SCREENS.list, cands)).choice).toBeNull();
    vision.responder = (await import('./helpers/mock-vision.js')).defaultResponder;
  });

  it('deep-locates small targets inside a crop and maps back to screen pixels', async () => {
    expect(needsDeepLocate({ left: 0, top: 0, width: 40, height: 20 })).toBe(true);
    expect(needsDeepLocate({ left: 0, top: 0, width: 120, height: 60 })).toBe(false);
    const r = await deepLocate(client(), SCREENS.list, 'the Add button', { center: [160, 90] }, { cropPx: 100 });
    // crop is 100x100 around (160,90) → left 110, top 40; bbox 40%-60% → 150..170 / 80..100.
    expect(r?.crop).toEqual({ left: 110, top: 40, width: 100, height: 100 });
    expect(r?.center).toEqual([160, 90]);
    expect(vision.requests.at(-1)!.images).toBe(1);
  });

  it('rejects a deep-locate answer that jumps to another element', async () => {
    vision.responder = () => '{"bbox_2d": [900, 900, 990, 990]}';
    const r = await deepLocate(
      client(),
      SCREENS.list,
      'the Add button',
      { center: [160, 90], rect: { left: 150, top: 80, width: 20, height: 20 } },
      { cropPx: 100 },
    );
    expect(r).toBeNull();
    vision.responder = (await import('./helpers/mock-vision.js')).defaultResponder;
  });

  it('never moves a tap out of the first-pass box (a short text link stays hit)', async () => {
    // First pass: a 244×22 box around a link; the crop answer's centre lies 10 px above the box.
    const rect = { left: 269, top: 274, width: 244, height: 22 };
    // Crop 320×320 around (391,285) on a 1280×720 screenshot → left 231, top 125.
    const big = (await import('../src/image/png.js')).solidPng(1280, 720, [240, 240, 240]);
    // Centre at crop px (178, 139) → screen (409, 264): above the box top (274).
    vision.responder = () => JSON.stringify({ bbox_2d: [500, 400, 612, 468] });
    expect(await deepLocate(client(), big, 'the task link', { center: [391, 285], rect }, { cropPx: 320 })).toBeNull();
    // Inside the box: accepted.
    vision.responder = () => JSON.stringify({ bbox_2d: [500, 450, 612, 500] });
    const ok = await deepLocate(client(), big, 'the task link', { center: [391, 285], rect }, { cropPx: 320 });
    expect(ok).not.toBeNull();
    expect(ok!.center[1]).toBeGreaterThanOrEqual(274);
    expect(ok!.center[1]).toBeLessThanOrEqual(296);
    vision.responder = (await import('./helpers/mock-vision.js')).defaultResponder;
  });
});

describe('describe prompt v2', () => {
  it('asks for elements with confidence, counters and occlusions, and uses the map vocabulary', () => {
    const p = describePrompt({ areas: ['Tasks'], overlays: ['edit task dialog'] });
    expect(p).toContain('Known app areas (reuse these exact names when one fits): Tasks.');
    expect(p).toContain(
      'Known overlay names (reuse one only for the same dialog: the same action on the same kind of thing; else name it yourself): edit task dialog.',
    );
    expect(p).toMatch(/"counters"/);
    expect(p).toMatch(/"occlusions"/);
    expect(p).toMatch(/label\|type\|region\|confidence/);
    expect(p).toMatch(/never put content in them/);
    // Elements come last, so a reply cut by the token limit keeps everything else.
    expect(p.indexOf('"elements"')).toBeGreaterThan(p.indexOf('"more_content"'));
  });

  it('parses compact and object elements, keeps controls only and collapses per-record links', () => {
    const els = cleanElements(
      parseElements([
        'New task|button|header|high',
        'Any status|dropdown|main list|0.9',
        { label: 'sort arrow', type: 'icon', region: 'main list', confidence: 'low' },
        'WEB-5|text|main list|high',
        '28 Nov 2026|text|main list|high',
        'Audit site navigation|link|main list|high',
        'Fix footer links|link|main list|high',
        'Design hero|link|main list|high',
        'Write pricing copy|link|main list|high',
        'AM|icon|main list|high',
        'Help|icon|footer bar|medium|occluded',
      ]),
    );
    expect(els.map((e) => `${e.label}:${e.type}:${e.confidence}`)).toEqual([
      'New task:button:high',
      'Any status:select:high',
      'sort arrow:icon:low',
      'row link:link:high',
      'Help:icon:medium',
    ]);
    expect(els.at(-1)!.occluded).toBe(true);
  });

  it('repairs a reply cut off inside the elements list', () => {
    const cut =
      '{"app_area":"Tasks","screen_kind":"list","counters":["Showing 1-16 of 41"],"elements":["New task|button|header|high","Next|button|footer bar|hi';
    const j = repairTruncatedJson(cut) as { counters: string[]; elements: string[] };
    expect(j.counters).toEqual(['Showing 1-16 of 41']);
    expect(j.elements).toEqual(['New task|button|header|high']);
    const { description, parsed } = parseDescription(cut);
    expect(parsed).toBe(true);
    expect(description.counters).toEqual(['Showing 1-16 of 41']);
    expect(description.primary_controls).toEqual(['New task']);
  });

  it('keeps content out of overlay names', () => {
    expect(normaliseOverlay('Edit WEB-1')).toBe('Edit');
    expect(normaliseOverlay('Delete "Launch copy" confirmation')).toBe('Delete confirmation');
    expect(normaliseOverlay('New task dialog')).toBe('New task dialog');
  });
});
