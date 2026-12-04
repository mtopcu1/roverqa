import { ScreenObservation, Step, UsageRecord, VisionCostPolicy } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MappedSubSteps } from '../src/hands/dump.js';
import { SessionHost, StopRequested } from '../src/host/session.js';
import { perceptualHash } from '../src/image/png.js';
import { RpcFailure } from '../src/transport/client.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, reportsOf, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  // Describe answers depend on the image: a different area per screen, so identification can tell them apart.
  vision = await new MockVision((req, i) => {
    if (!req.prompt.includes('STRUCTURE')) return 'OK';
    return JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(i) });
  }).start();
});
afterAll(() => vision.stop());

function make(
  start: Buffer,
  script: ConstructorParameters<typeof FakeHands>[1] = [],
  link = new FakeLink({ 'screen.identify': memoryMatcher().identify }),
  cost: Partial<VisionCostPolicy> = {},
) {
  const hands = new FakeHands(start, script);
  const host = new SessionHost(
    sessionContext({ cost: VisionCostPolicy.parse(cost), appInstance: 'inst_test0001' }),
    hands,
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  return { host, hands, link };
}

const describes = () => vision.requests.filter((r) => r.prompt.includes('STRUCTURE')).length;

function planMapped(shots: Buffer[]): MappedSubSteps {
  const substeps = shots.map((_, i) => ({
    index: i,
    kind: 'plan' as const,
    status: 'finished' as const,
    started_at: new Date().toISOString(),
    duration_ms: 10,
    thought: `plan ${i}`,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: { input: 9000, output: 50, cache_read: 0, cache_write: 0, calls: 1 },
    error: null,
  }));
  return {
    substeps,
    planShots: new Map(shots.map((s, i) => [i, s])),
    tokens: { input: 9000 * shots.length, output: 50 * shots.length, calls: shots.length },
  };
}

describe('session host: automatic recording', () => {
  it('look() records an observation and a contract-valid step, then identifies the screen', async () => {
    const { host, link } = make(SCREENS.list);
    host.setBrainThought('Let me look around.');
    const v = await host.call('look', {});
    expect(v.location).toMatchObject({ status: 'new', visits: 1 });
    expect(v.unchanged).toBe(false);
    const [obs] = link.of('observation') as { observation: ScreenObservation }[];
    expect(ScreenObservation.parse(obs!.observation)).toBeTruthy();
    expect(obs!.observation).toMatchObject({ source: 'look', phash: perceptualHash(SCREENS.list), description_from: null });
    const { step } = (link.of('step') as { step: Step }[])[0]!;
    expect(Step.parse(step)).toEqual(step);
    expect(step).toMatchObject({ seq: 1, tool: 'look', brain_thought: 'Let me look around.', observation_ids: [obs!.observation.id] });
    expect(link.blobs.has(step.screenshot_after.sha256)).toBe(true);
    // Observations are sent before the step that references them.
    expect(link.durable.findIndex((d) => d.type === 'observation')).toBeLessThan(link.durable.findIndex((d) => d.type === 'step'));
    const usage = link.of('usage') as { records: UsageRecord[] }[];
    expect(usage.flatMap((u) => u.records).map((r) => UsageRecord.parse(r).purpose)).toEqual(['describe']);
  });

  it('describes again when even a few pixels changed (exact match by default)', async () => {
    const { host } = make(SCREENS.list, [{ after: SCREENS.listNoise }]);
    await host.call('look', {});
    const before = describes();
    const out = await host.call('act', { instruction: 'click the empty area' });
    expect(describes()).toBe(before + 1);
    expect(host.pendingCounterSnapshot).not.toHaveProperty('describe_reused');
    expect(out.screen.unchanged).toBe(true); // the act's own pixel check still calls it "no visible change"
  });

  it('phash mode keeps the older coarse match', async () => {
    const { host } = make(SCREENS.list, [{ after: SCREENS.listNoise }], undefined, { identical_match: 'phash' });
    await host.call('look', {});
    const before = describes();
    await host.call('act', { instruction: 'click the empty area' });
    expect(describes()).toBe(before);
  });

  it('reuses an older description for a screenshot seen a few steps ago, and still identifies it', async () => {
    const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
    const { host } = make(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.list }], link);
    await host.call('look', {});
    await host.call('act', { instruction: 'open the first task' });
    const before = describes();
    const identifies = () => link.rpcCalls.filter((c) => c.method === 'screen.identify').length;
    const identified = identifies();
    const out = await host.call('act', { instruction: 'go back to the list' });
    expect(describes()).toBe(before);
    expect(identifies()).toBe(identified + 1);
    expect(out.screen.unchanged).toBe(false);
    const obs = (link.of('observation') as { observation: ScreenObservation }[]).map((o) => o.observation);
    expect(obs.at(-1)!.description_from).toBe(obs[0]!.id);
    const steps = (link.of('step') as { step: Step }[]).map((x) => x.step);
    expect(steps.at(-1)!.result.counters).toMatchObject({ describe_reused: 1 });
  });

  it('near-exact tolerance reuses within identical_max_changed_pixels', async () => {
    const { host, link } = make(SCREENS.list, [{ after: SCREENS.listNoise }], undefined, { identical_max_changed_pixels: 4 });
    await host.call('look', {});
    const before = describes();
    const out = await host.call('act', { instruction: 'click the empty area' });
    expect(describes()).toBe(before);
    expect(out.screen.unchanged).toBe(true);
    expect(out.screen.location.status).toBe('known');
    const obs = (link.of('observation') as { observation: ScreenObservation }[]).map((o) => o.observation);
    expect(obs[1]!.description_from).toBe(obs[0]!.id);
    const steps = (link.of('step') as { step: Step }[]).map((s) => s.step);
    expect(steps[1]!.screen_at_capture.method).toBe('identical_skip');
    expect(steps[1]!.timings.describe_ms).toBeNull();
  });

  it('identifies plan screenshots where navigation happened (screens passed through)', async () => {
    const mapped = planMapped([SCREENS.list, SCREENS.detail, SCREENS.dialog]);
    const { host, link } = make(SCREENS.list, [{ after: SCREENS.dialog, mapped }]);
    const out = await host.call('act', { instruction: 'open the first task and click Delete' });
    const obs = (link.of('observation') as { observation: ScreenObservation }[]).map((o) => o.observation);
    // plan 0 = same as before (no observation), plan 1 = detail (navigation), plan 2 = dialog, then after-act = dialog (identical skip).
    expect(obs.map((o) => [o.source, o.substep_index])).toEqual([
      ['plan_screenshot', 1],
      ['plan_screenshot', 2],
      ['after_act', null],
    ]);
    expect(out.passed_through.map((l) => l.status)).toEqual(['new']);
    const { step } = (link.of('step') as { step: Step }[])[0]!;
    expect(step.substeps.map((s) => s.screenshot?.sha256 ?? null).every(Boolean)).toBe(true);
    expect(step.substeps[1]!.observation_id).toBe(obs[0]!.id);
    expect(step.observation_ids).toEqual(obs.map((o) => o.id));
    expect(step.vision_tokens.input).toBeGreaterThanOrEqual(27_000);
    expect(Step.parse(step)).toEqual(step);
  });

  it('reports a screen reached inside the act as changed and new, even though the after-shot reuses the plan shot', async () => {
    const mapped = planMapped([SCREENS.list, SCREENS.detail]);
    const { host } = make(SCREENS.list, [{ after: SCREENS.detail, mapped }]);
    const out = await host.call('act', { instruction: 'open the first task' });
    expect(out.screen.unchanged).toBe(false);
    expect(out.screen.location.status).toBe('new');
    expect(out.passed_through).toEqual([]);
  });

  it('substitutes credentials only at typing time and never records values', async () => {
    const { host, hands, link } = make(SCREENS.list, [{ after: SCREENS.detail }]);
    // The screen is the sign-in form (credentials are typed nowhere else).
    const responder = vision.responder;
    vision.responder = (req, i) =>
      req.prompt.includes('sign-in') ? '{"answer":"yes","explanation":"A sign-in form."}' : responder(req, i);
    await host.call('act', { instruction: 'type {{cred:demo-user}} into Password' });
    vision.responder = responder;
    expect(hands.acts[0]).toBe('type s3cret-pass into Password');
    expect(JSON.stringify(link.durable)).not.toContain('s3cret-pass');
    const { step } = (link.of('step') as { step: Step }[])[0]!;
    expect(step.instruction).toBe('type {{cred:demo-user}} into Password');
  });

  it('degrades when control is offline: identification is deferred, recall answers locally', async () => {
    const link = new FakeLink();
    link.offline = true;
    const { host } = make(SCREENS.list, [], link);
    const v = await host.call('look', {});
    expect(v.location).toMatchObject({ status: 'unknown', screen_id: null });
    const steps = (link.of('step') as { step: Step }[]).map((s) => s.step);
    expect(steps[0]!.screen_at_capture.method).toBe('offline');
    const r = await host.call('recall', {});
    expect(r.screens).toEqual([]);
    expect(r.suggestions[0]).toMatch(/unreachable/);
  });

  it('records scroll as a step with scroll coverage', async () => {
    vision.responder = (req) =>
      req.prompt.includes('STRUCTURE') ? JSON.stringify({ ...CANNED_DESCRIPTION, more_content: { below: false, right: false } }) : 'OK';
    const { host, hands, link } = make(SCREENS.list);
    await host.call('scroll', { direction: 'down', amount: 'page' });
    expect(hands.scrolls).toEqual(['down:page']);
    const { observation } = (link.of('observation') as { observation: ScreenObservation }[])[0]!;
    expect(observation.scroll.vertical).toBe(1);
    const { step } = (link.of('step') as { step: Step }[])[0]!;
    expect(step).toMatchObject({ tool: 'scroll', substeps: [{ action_type: 'Scroll', scroll: { direction: 'down' } }] });
    vision.responder = (req, i) =>
      req.prompt.includes('STRUCTURE') ? JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(i) }) : 'OK';
  });

  it('replays a known route and reports where it failed', async () => {
    const matcher = memoryMatcher();
    const link = new FakeLink({
      'screen.identify': matcher.identify,
      'memory.route': () => ({
        path: [
          {
            transition_id: 'trn_test0001',
            from_screen_id: 'scr_mock0001',
            to_screen_id: 'scr_mock0002',
            action: 'tap "Tasks"',
            replay: [],
          },
          {
            transition_id: 'trn_test0002',
            from_screen_id: 'scr_mock0002',
            to_screen_id: 'scr_zzzz9999',
            action: 'tap "First task"',
            replay: [],
          },
        ],
        from_start: false,
      }),
    });
    const { host } = make(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.dialog }], link);
    await host.call('look', {});
    const r = await host.call('route_to', { screen_id: 'scr_zzzz9999' });
    // Hop 1 lands on scr_mock0002 as predicted; hop 2 lands somewhere other than the target.
    expect(r).toMatchObject({ outcome: 'failed', steps_total: 2, failed_at_step: 1 });
    const steps = (link.of('step') as { step: Step }[]).map((s) => s.step);
    expect(steps.at(-1)!.tool).toBe('route_to');
  });

  /** Symptom checks: "no" for the toast question, "yes" otherwise. */
  const symptomVision = () => {
    vision.responder = (req) =>
      JSON.stringify(
        req.prompt.includes('Is there a toast?')
          ? { answer: 'no', explanation: 'No toast.' }
          : { answer: 'yes', explanation: 'A red banner.' },
      );
  };

  it('reports a suspect as one report record, with its question answered as a measurement', async () => {
    symptomVision();
    const { host, link } = make(SCREENS.list);
    await host.call('look', {});
    await host.call('scroll', { direction: 'down' });
    const r = await host.call('report_suspect', {
      title: 'Save shows {{cred:demo-user}} error',
      severity: 'S3',
      expected: 'saved',
      actual: 'error s3cret-pass',
      steps: 'open, save',
      symptom_check: 'Is there an error banner?',
      symptom_kind: 'static',
    });
    expect(r.message).toMatch(/^Recorded with evidence/);
    const [report] = reportsOf(link);
    expect(report!.id).toBe(r.report_id);
    expect(report!.said).toEqual({ what: 'error {{cred:demo-user}}', expected: 'saved' });
    // The question was asked of the screen as it is, and answered.
    expect(report!.measurements).toHaveLength(1);
    expect(report!.measurements[0]).toMatchObject({
      instrument: 'vision_question',
      question: 'Is there an error banner?',
      answer: { known: true, value: 'yes' },
    });
    expect(report!.measurements[0]!.frames).toHaveLength(1);
    // Nothing else left the agent for it: no call to control about the report.
    expect(link.rpcCalls.map((c) => c.method).filter((m) => m.startsWith('finding.'))).toEqual([]);
  });

  it('tells the brain when the symptom check does not see the symptom', async () => {
    symptomVision();
    const { host, link } = make(SCREENS.list);
    await host.call('look', {});
    await host.call('scroll', { direction: 'down' });
    const r = await host.call('report_suspect', {
      title: 'Toast missing',
      severity: 'S4',
      expected: 'a toast',
      actual: 'no toast',
      steps: 'save',
      symptom_check: 'Is there a toast?',
      symptom_kind: 'static',
    });
    expect(r.message).toMatch(/^Sent with the answer "no"/);
    expect(r.message).toContain('No toast.');
    // The report went all the same, with the answer as its measurement: control decides what it is.
    const [report] = reportsOf(link);
    expect(report!.id).toBe(r.report_id);
    expect(report!.measurements[0]!.answer).toMatchObject({ known: true, value: 'no' });
  });

  it('done() only ends mission sessions', async () => {
    const hands = new FakeHands(SCREENS.list);
    const host = new SessionHost(
      sessionContext({ mode: 'discovery' }),
      hands,
      new VisionClient(visionEndpoint(vision.url)),
      new FakeLink(),
      async () => {},
    );
    expect(await host.call('done', { outcome: 'completed', summary: 'bored' })).toEqual({ acknowledged: false });
    expect(host.doneResult).toBeNull();
  });

  it('done() is recorded and tools refuse work after a stop request', async () => {
    const { host } = make(SCREENS.list);
    expect(await host.call('done', { outcome: 'completed', summary: 'all good' })).toEqual({ acknowledged: true });
    expect(host.doneResult).toEqual({ outcome: 'completed', summary: 'all good' });
    host.requestStop();
    await expect(host.call('look', {})).rejects.toBeInstanceOf(StopRequested);
  });
});

describe('control failures', () => {
  function failing(rpcs: ConstructorParameters<typeof FakeLink>[0]) {
    const lines: string[] = [];
    const link = new FakeLink(rpcs);
    const host = new SessionHost(
      sessionContext({ log: (m) => lines.push(m) }),
      new FakeHands(SCREENS.list),
      new VisionClient(visionEndpoint(vision.url)),
      link,
      async () => {},
    );
    return { host, link, lines };
  }
  const fail = (code: string, message: string) => () => {
    throw new RpcFailure(code, message);
  };

  it('an error answer from control is not "offline": the step and the brain say so, and the agent log has it', async () => {
    const { host, link, lines } = failing({
      'screen.identify': fail('internal', 'identify broke'),
      'memory.recall': fail('not_found', 'no such job'),
    });
    await host.call('look', {});
    const step = Step.parse((link.of('step') as { step: unknown }[]).at(-1)!.step);
    expect(step.screen_at_capture.method).toBe('control_error');
    const recall = await host.call('recall', {});
    expect(recall.suggestions.join(' ')).not.toMatch(/unreachable/);
    expect(recall.suggestions.join(' ')).toMatch(/control answered with an error/i);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/screen\.identify.*identify broke/),
        expect.stringMatching(/memory\.recall.*no such job/),
      ]),
    );
    // Offline stays the designed degrade.
    const offline = failing({});
    await offline.host.call('look', {});
    expect(Step.parse((offline.link.of('step') as { step: unknown }[]).at(-1)!.step).screen_at_capture.method).toBe('offline');
  });

  it('an assignment request control cannot answer leaves the agent without a target: acts are not refused', async () => {
    const { host, link, lines } = failing({ 'screen.identify': memoryMatcher().identify } as ConstructorParameters<typeof FakeLink>[0]);
    link.nextAssignment = async () => {
      throw new RpcFailure('internal', 'assignments table locked');
    };
    await host.call('look', {});
    expect((await host.call('act', { instruction: 'click Settings' })).rejected).toBeNull();
    expect((await host.call('act', { instruction: 'click Members' })).rejected).toBeNull();
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/assignment\.request.*assignments table locked/)]));
  });
});
