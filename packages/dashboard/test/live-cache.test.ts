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
});
