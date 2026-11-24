import { ScreenDescription } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkSymptom, deepLocate, needsDeepLocate, pickGreyZone } from '../src/vision/checks.js';
import { VisionClient } from '../src/vision/client.js';
import { canonicalText, describeScreen, identityKey, normaliseTitle, parseDescription } from '../src/vision/describe.js';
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
});
