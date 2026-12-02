// Contract for exploration and steering (spec §21, §22): describe v2 fields, act verification, element outcomes.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  ArrivalChecklist,
  DURABLE_AGENT_MESSAGES,
  MCP_TOOLS,
  PROTOCOL_VERSION,
  ScreenDescription,
  SteerAssignment,
  Step,
} from '../src/index.js';

const steps = (): Step[] =>
  (JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/taskboard/steps.json', import.meta.url)), 'utf8')) as unknown[]).map((s) =>
    Step.parse(s),
  );

const OLD_DESCRIPTION = {
  app_area: 'Tasks',
  screen_kind: 'list',
  title: 'All tasks',
  nav_selected: 'Tasks',
  overlay: null,
  regions: ['header', 'main list'],
  primary_controls: ['New task'],
  anomalies: [],
  scrollable: { vertical: true, horizontal: false },
  more_content: { below: true, right: false },
};

describe('describe v2 (additive)', () => {
  it('parses a v1 description with empty elements, counters and occlusions', () => {
    const d = ScreenDescription.parse(OLD_DESCRIPTION);
    expect(d.elements).toEqual([]);
    expect(d.counters).toEqual([]);
    expect(d.occlusions).toEqual([]);
  });

  it('carries element type and interactivity confidence', () => {
    const d = ScreenDescription.parse({
      ...OLD_DESCRIPTION,
      elements: [{ label: 'Open', type: 'link', region: 'main list', confidence: 'high' }],
      counters: ['Showing 1-16 of 41'],
      occlusions: ['help button covers the Next link'],
    });
    expect(d.elements[0]!.occluded).toBe(false);
    expect(() =>
      ScreenDescription.parse({ ...OLD_DESCRIPTION, elements: [{ label: 'x', type: 'blob', region: null, confidence: 'high' }] }),
    ).toThrow();
  });
});

describe('act verification', () => {
  it('is optional on steps and present on fixture act steps', () => {
    const acts = steps().filter((s) => s.tool === 'act');
    expect(acts.length).toBeGreaterThan(0);
    for (const s of acts) expect(s.result.verification?.outcome).toBeDefined();
    const { verification: _v, ...result } = acts[0]!.result;
    expect(Step.parse({ ...acts[0]!, result }).result.verification).toBeUndefined();
  });
});

describe('element outcomes and broken edges', () => {
  it('are durable agent messages', () => {
    expect(DURABLE_AGENT_MESSAGES).toContain('element.outcome');
    expect(DURABLE_AGENT_MESSAGES).toContain('route.edge_broken');
    const m = AgentMessage.parse({
      v: PROTOCOL_VERSION,
      id: 'm1',
      ts: '2026-11-24T10:00:00.000Z',
      type: 'element.outcome',
      seq: 3,
      payload: {
        outcome: {
          id: 'elo_test0001',
          project_id: 'prj_test0001',
          job_id: 'job_test0001',
          session_id: 'ses_test0001',
          step_id: 'stp_test0001',
          screen_id: null,
          observation_id: 'obs_test0001',
          element: { label: 'Archive', type: 'button', region: 'toolbar' },
          probe: 'act',
          outcome: 'dead_control_candidate',
          to_screen_id: null,
          to_observation_id: null,
          confidence_after: 'high',
          at: '2026-11-24T10:00:00.000Z',
        },
      },
    });
    expect(m.type).toBe('element.outcome');
  });
});

describe('steering shapes', () => {
  it('an assignment parses: one target, or none with the reason', () => {
    const target = {
      target_id: 't1',
      screen_id: 'scr_test0001',
      screen_name: 'Tasks › List',
      area: 'Tasks',
      kind: 'element',
      element: { label: 'Filter', type: 'button', region: 'toolbar' },
      region_band: null,
      score: 0.8,
      reason: 'untried, high confidence',
      random: false,
    };
    const base = { pick_id: 'pck_test0001', claim_id: null, expires_at: null, route_needed: true };
    expect(SteerAssignment.parse({ ...base, kind: 'assigned', target, free_reason: null }).target?.target_id).toBe('t1');
    expect(SteerAssignment.parse({ ...base, kind: 'free', target: null, free_reason: 'nothing open' }).kind).toBe('free');
    expect(SteerAssignment.safeParse({ ...base, kind: 'override', target, free_reason: null }).success).toBe(false);
  });

  it('MCP tools expose skip_target (a reason is required) and checklist; no shortlist tools', () => {
    expect(MCP_TOOLS.skip_target.input.parse({ reason: 'not on the screen' }).reason).toBe('not on the screen');
    expect(() => MCP_TOOLS.skip_target.input.parse({})).toThrow();
    expect(Object.keys(MCP_TOOLS)).not.toContain('shortlist');
    expect(Object.keys(MCP_TOOLS)).not.toContain('pick_target');
    expect(
      ArrivalChecklist.parse({
        screen_id: null,
        screen_name: null,
        untried_elements: [],
        untried_inputs: [{ field: 'Title', classes: ['empty', 'long'] }],
        escape_back_tried: false,
        double_click_tried: false,
        unscrolled: false,
        done: false,
      }).untried_inputs,
    ).toHaveLength(1);
  });
});
