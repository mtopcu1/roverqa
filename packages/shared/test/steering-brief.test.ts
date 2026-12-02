import { describe, expect, it } from 'vitest';
import { MemoryVocabularyParams, MemoryVocabularyResult, Run, RunSteeringMetrics, SessionBriefing } from '../src/index.js';

const ts = '2026-11-24T10:00:00.000Z';

describe('steering contract (W2)', () => {
  it('run steering metrics parse and stay optional on Run', () => {
    const m = RunSteeringMetrics.parse({
      computed_at: ts,
      steps: 40,
      coverage: { screens_known: 20, screens_visited: 13, ratio: 0.65 },
      area_shares: [{ area: 'tasks', steps: 9, share: 0.225 }],
      largest_area_share: 0.225,
      picks: [{ kind: 'assigned', picks: 2, findings: 1, findings_per_pick: 0.5 }],
      brake_activations: 1,
      per_agent: [{ job_id: 'job_abc123', steps: 40, screens_visited: 13, largest_area: { area: 'tasks', share: 0.225 } }],
    });
    expect(m.coverage.ratio).toBe(0.65);
    expect(Run.shape.steering.safeParse(undefined).success).toBe(true);
    expect(RunSteeringMetrics.safeParse({ ...m, picks: [{ ...m.picks[0], kind: 'guess' }] }).success).toBe(false);
  });

  it('briefing steering fields are optional', () => {
    const base = {
      project_name: 'p',
      persona_prompt: 'x',
      mode: 'discovery',
      mission_goal: null,
      handover_summary: null,
      known_screens: [],
      least_visited: [],
      flows_tested: [],
      open_findings: [],
      known_limits: [],
      vocabulary: [],
      credential_refs: [],
    };
    expect(SessionBriefing.parse(base).gaps).toBeUndefined();
    const full = SessionBriefing.parse({
      ...base,
      known_areas: [{ area: 'tasks', screens: 3, visits: 9, open_exits: 4 }],
      gaps: ['Settings › Form never visited'],
      open_suspects: ['Counter off by one (Tasks › List)'],
      other_agents: [{ agent: 'a2', area: 'board', target: 'Board › Dashboard: "New task"' }],
      overlay_vocabulary: ['new task'],
    });
    expect(full.known_areas?.[0]?.open_exits).toBe(4);
  });

  it('memory.vocabulary rpc', () => {
    expect(MemoryVocabularyParams.parse({ job_id: 'job_abc123' })).toEqual({ job_id: 'job_abc123' });
    expect(MemoryVocabularyResult.parse({ areas: ['tasks'], overlays: [] }).areas).toEqual(['tasks']);
  });
});

describe('steering RPCs', () => {
  it('lists memory.vocabulary, steer.assign, steer.skip and claim.renew', async () => {
    const { RPC_METHODS: m, DiscoveryMode } = await import('../src/index.js');
    expect(Object.keys(m)).toEqual(expect.arrayContaining(['memory.vocabulary', 'steer.assign', 'steer.skip', 'claim.renew']));
    expect(Object.keys(m)).not.toEqual(expect.arrayContaining(['steer.shortlist']));
    expect(m['steer.assign'].params.parse({ job_id: 'job_abc123', screen_id: null })).toEqual({
      job_id: 'job_abc123',
      screen_id: null,
      executed: null,
    });
    expect(() => m['steer.skip'].params.parse({ job_id: 'job_abc123', pick_id: 'pck_abc123', screen_id: null, reason: '' })).toThrow();
    expect(m['claim.renew'].params.parse({ claim_id: 'clm_abc123' })).toEqual({ claim_id: 'clm_abc123' });
    // Spec §21.9: about 20 % of targets are random draws by default.
    expect(DiscoveryMode.parse({ kind: 'discovery', end: { kind: 'manual' } }).randomness).toBe(0.2);
  });
});
