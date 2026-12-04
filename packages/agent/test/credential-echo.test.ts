// An app that shows a credential back (a search page that repeats the query, a profile with an API key, an error
// that echoes the input): the value must not leave the agent. The vision description, the observation and canonical
// text sent to control, the identify call, the step, the report record and every tool reply to the brain carry
// `{{cred:name}}` instead (spec §10).
import { ScreenDescription } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { maskAgentText, maskAppText, maskDescription } from '../src/masking/credentials.js';
import { bridgeHandler, startToolBridge, type ToolBridge } from '../src/mcp/bridge.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, reportsOf, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const VALUE = 's3cret-pass'; // the demo-user credential in sessionContext()
const REF = '{{cred:demo-user}}';

/** What a vision model returns for a screen that shows the value back. */
const ECHOING: ScreenDescription = ScreenDescription.parse({
  ...CANNED_DESCRIPTION,
  title: `No results for "${VALUE}"`,
  anomalies: [`Error: password ${VALUE} is invalid`],
  primary_controls: ['Search', `Copy ${VALUE}`],
  elements: [{ label: `API key ${VALUE}`, type: 'text', region: 'main', confidence: 'low', occluded: false }],
  counters: [`0 matches for ${VALUE}`],
});

let vision: MockVision;
let bridge: ToolBridge;
let host: SessionHost;
let link: FakeLink;
let call: ReturnType<typeof bridgeHandler>;

beforeAll(async () => {
  vision = await new MockVision((req) => {
    if (req.prompt.includes('STRUCTURE')) return JSON.stringify(ECHOING);
    return JSON.stringify({ answer: 'yes', explanation: `The banner says ${VALUE} is wrong.` });
  }).start();
  link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
  host = new SessionHost(
    sessionContext({ appInstance: 'inst_test0001' }),
    new FakeHands(SCREENS.list, [{ after: SCREENS.detail, outcome: { summary: `typed ${VALUE} and searched` } }]),
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  bridge = await startToolBridge(() => host);
  call = bridgeHandler(bridge.url, bridge.token);
});
afterAll(async () => {
  await bridge.close();
  await vision.stop();
});

describe('a credential value the app shows back', () => {
  it('never leaves the agent: control gets references, the brain gets references', async () => {
    host.setBrainThought(`The page shows ${VALUE}, interesting.`);
    const look = await call('look', {});
    const act = await call('act', { instruction: `search for ${VALUE}` });
    await call('scroll', { direction: 'down' });
    const suspect = await call('report_suspect', {
      title: 'Search echoes the password',
      severity: 'S2',
      expected: 'no secret on screen',
      actual: 'the password is shown',
      steps: 'search',
      symptom_check: 'Does the page show the password?',
      symptom_kind: 'static',
    });

    // Brain side: every tool reply.
    for (const r of [look, act, suspect]) {
      expect(r.isError).toBe(false);
      expect(r.text).not.toContain(VALUE);
    }
    expect(look.text).toContain(REF);

    // Control side: every durable frame and every RPC.
    const sent = JSON.stringify({ durable: link.durable, rpc: link.rpcCalls });
    expect(sent).not.toContain(VALUE);
    const obs = link.of('observation') as { observation: { description: ScreenDescription; canonical_text: string } }[];
    expect(obs[0]!.observation.description.title).toBe(`No results for "${REF}"`);
    expect(obs[0]!.observation.canonical_text).not.toContain(VALUE);
    const steps = (link.of('step') as { step: { brain_thought: string | null; result: { summary: string | null } } }[]).map((s) => s.step);
    expect(steps[0]!.brain_thought).toContain(REF);
    expect(steps.some((s) => s.result.summary?.includes(REF))).toBe(true);
    const [report] = reportsOf(link);
    expect(report!.measurements[0]!.answer).toMatchObject({ known: true, value: 'yes' });
    expect(JSON.stringify(report)).not.toContain(VALUE);
  });
});

describe('the two masking rules', () => {
  const creds = [
    { name: 'short', value: 'abc' },
    { name: 'pw', value: 'hunter22' },
    { name: 'pw-long', value: 'hunter22-admin' },
  ];
  it('masks the longest value first and leaves values under 4 characters alone', () => {
    expect(maskAppText('hunter22-admin / hunter22 / abc', creds)).toBe('{{cred:pw-long}} / {{cred:pw}} / abc');
    expect(maskAgentText('abc', creds)).toBe('{{cred:short}}');
    expect(maskAppText('', creds)).toBe('');
  });
  it('masks every free-text field of a description and keeps the rest', () => {
    const d = maskDescription(ECHOING, [{ name: 'demo-user', value: VALUE }]);
    expect(JSON.stringify(d)).not.toContain(VALUE);
    expect(d.screen_kind).toBe(ECHOING.screen_kind);
    expect(d.elements[0]).toMatchObject({ type: 'text', confidence: 'low', label: `API key ${REF}` });
  });
});

describe('a short credential in text the agent wrote', () => {
  it('is masked in the step the same way as in the suspect report: at any length', async () => {
    const v = await new MockVision((req) => (req.prompt.includes('STRUCTURE') ? JSON.stringify(CANNED_DESCRIPTION) : 'OK')).start();
    try {
      const l = new FakeLink({ 'screen.identify': memoryMatcher().identify });
      const h = new SessionHost(
        { ...sessionContext(), credentials: [{ name: 'pin', value: '42' }] },
        new FakeHands(SCREENS.list, []),
        new VisionClient(visionEndpoint(v.url)),
        l,
        async () => {},
      );
      h.setBrainThought('typing 42');
      await h.call('look', {});
      const { step } = (l.of('step') as { step: { brain_thought: string | null } }[])[0]!;
      expect(step.brain_thought).toBe('typing {{cred:pin}}');
    } finally {
      await v.stop();
    }
  });
});
