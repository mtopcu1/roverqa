import type { Host } from '@roverqa/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { applyLiveEvent, upsertStep } from '../src/data/hooks.js';
import { loadBundle } from './load.js';

const steps = loadBundle().steps.filter((s) => s.session_id === 'ses_run1a1');

describe('live feed cache', () => {
  it('upserts steps by id in seq order', () => {
    const list = upsertStep(
      [steps[2]!, steps[0]!].sort((a, b) => a.seq - b.seq),
      steps[1]!,
    );
    expect(list.map((s) => s.seq)).toEqual([1, 2, 3]);
    const changed = { ...steps[1]!, brain_thought: 'updated' };
    expect(upsertStep(list, changed)[1]!.brain_thought).toBe('updated');
  });
  it('appends step.created to a loaded session and ignores sessions not loaded', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sessionSteps', 'ses_run1a1'], [steps[0]!]);
    applyLiveEvent(qc, { type: 'step.created', step: steps[1]! });
    expect(qc.getQueryData<unknown[]>(['sessionSteps', 'ses_run1a1'])).toHaveLength(2);
    applyLiveEvent(qc, { type: 'step.created', step: { ...steps[1]!, session_id: 'ses_other1' } });
    expect(qc.getQueryData(['sessionSteps', 'ses_other1'])).toBeUndefined();
  });
  it('invalidates the map on map.updated', () => {
    const qc = new QueryClient();
    qc.setQueryData(['getMap', {}], { x: 1 });
    applyLiveEvent(qc, { type: 'map.updated', map_version: 9 });
    expect(qc.getQueryState(['getMap', {}])!.isInvalidated).toBe(true);
  });
  it('replaces the host in place on host.updated (containers appear and go live)', () => {
    const qc = new QueryClient();
    const a = { id: 'hst_a', name: 'a', max_agents: 2, slots: [] } as unknown as Host;
    const b = { id: 'hst_b', name: 'b', max_agents: 1, slots: [] } as unknown as Host;
    qc.setQueryData(['listHosts', {}], [a, b]);
    const a2 = { ...a, slots: [{ job_id: 'job_x' }] } as unknown as Host;
    applyLiveEvent(qc, { type: 'host.updated', host: a2 });
    expect(qc.getQueryData(['listHosts', {}])).toEqual([a2, b]);
    expect(qc.getQueryData(['getHost', { params: { host_id: 'hst_a' } }])).toEqual(a2);
    const c = { id: 'hst_c', name: 'c', max_agents: 1, slots: [] } as unknown as Host;
    applyLiveEvent(qc, { type: 'host.updated', host: c });
    expect(qc.getQueryData<Host[]>(['listHosts', {}])!.map((h) => h.id)).toEqual(['hst_a', 'hst_b', 'hst_c']);
  });
});
