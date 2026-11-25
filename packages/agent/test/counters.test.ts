// Agent counters (`Step.result.counters`, summed into RunMetrics.agent_counters) and the hints line for the brain.
import { type ArrivalChecklist, computeRunMetrics, type McpToolOutput, Step } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { renderChecklist, renderToolOutput } from '../src/mcp/render.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision(() => JSON.stringify(CANNED_DESCRIPTION)).start();
});
afterAll(() => vision.stop());

describe('agent counters', () => {
  it('ride on the next finished step and are cleared afterwards', async () => {
    const hands = new FakeHands(SCREENS.list, []);
    const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
    const host = new SessionHost(
      sessionContext({ mode: 'discovery' }),
      hands,
      new VisionClient(visionEndpoint(vision.url)),
      link,
      async () => {},
    );
    host.count('brain_resets');
    host.count('describe_reused', 2);
    host.count('ignored', 0);
    await host.call('look', {});
    await host.call('look', {});
    const steps = (link.of('step') as { step: unknown }[]).map((p) => Step.parse(p.step));
    expect(steps[0]!.result.counters).toEqual({ brain_resets: 1, describe_calls: 1, describe_reused: 2 });
    expect(steps[1]!.result.counters).toEqual({ describe_reused: 1 });
    expect(host.pendingCounterSnapshot).toEqual({});
  });

  it('are summed per run into agent_counters', () => {
    const m = computeRunMetrics({
      run: { id: 'run_aaaa1', project_id: 'prj_aaaa1', created_at: '2026-11-24T10:00:00.000Z', started_at: null, ended_at: null },
      now: '2026-11-24T11:00:00.000Z',
      final: false,
      steps: [
        { tool: 'look', verified: undefined, failed: false, counters: { describe_reused: 1, b: 2 } },
        { tool: 'act', verified: true, failed: false, counters: { describe_reused: 3 } },
        { tool: 'act', verified: true, failed: false },
      ],
      screens_known: 0,
      screens_visited: 0,
      area_steps: new Map(),
      picks: [],
      findings: [],
      usage: [],
    });
    expect(m.agent_counters).toEqual({ b: 2, describe_reused: 4 });
    expect(Object.keys(m.agent_counters)).toEqual(['b', 'describe_reused']);
  });
});

describe('hints line', () => {
  const checklist: ArrivalChecklist = {
    screen_id: null,
    screen_name: 'Tasks › list',
    untried_elements: [],
    untried_inputs: [],
    escape_back_tried: true,
    double_click_tried: true,
    unscrolled: false,
    done: true,
    hints: ['Not tried here yet: Back.'],
  };

  it('a done checklist with hints still shows the hints', () => {
    expect(renderChecklist(checklist)).toMatch(/\n- Not tried here yet: Back\./);
    expect(renderChecklist({ ...checklist, hints: [] })).toMatch(/: done\./);
  });

  it('act hints are rendered once, not repeated from the checklist', () => {
    const out = {
      status: 'ok',
      summary: null,
      error: null,
      actions: [],
      passed_through: [],
      screen: {
        location: { screen_id: null, name: 'Tasks › list', status: 'unknown', visits: 0, expected_screen: null },
        description: {
          app_area: 'Tasks',
          screen_kind: 'list',
          title: null,
          nav_selected: null,
          overlay: null,
          regions: [],
          primary_controls: [],
          anomalies: [],
          scrollable: { vertical: false, horizontal: false },
          more_content: { below: false, right: false },
          elements: [],
          counters: [],
          occlusions: [],
        },
        unchanged: false,
        step_seq: 1,
      },
      verification: null,
      rejected: null,
      checklist,
      hints: ['Not tried here yet: Back.', 'Toggle the theme, then visit 2–3 other screens.'],
    } as unknown as McpToolOutput<'act'>;
    const text = renderToolOutput('act', out);
    expect(text.match(/Not tried here yet/g)).toHaveLength(1);
    expect(text).toMatch(/\nHint: Toggle the theme/);
  });
});
