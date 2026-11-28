// The fixture adapter follows control's rules instead of its own copies: a finding action is allowed exactly when the
// contract's user-action table allows it, and a project PATCH merges like control's (decision W1), so the demo and the e2e
// tests can't accept what control refuses.
import { FINDING_STATUSES, type Finding, type FindingStatus, userActionAllowed } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { deepMerge } from '../../control/src/util/merge.js';
import type { ApiRequestError } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { loadBundle } from './load.js';

const P = 'prj_taskboard';
const ACTIONS = { retry_repro: 'repro_queued', reject: 'rejected', mark_known_limit: 'known_limit' } as const;

/** A fresh adapter with one finding forced into `status`. */
function withFinding(status: FindingStatus) {
  const bundle = loadBundle();
  const f = bundle.findings[0] as Finding;
  f.status = status;
  return { api: createFixtureApi(bundle, { speed: 1 }), id: f.id };
}

describe('finding actions follow the contract', () => {
  for (const [action, to] of Object.entries(ACTIONS) as [keyof typeof ACTIONS, FindingStatus][]) {
    it.each(FINDING_STATUSES)(`${action} on %s`, async (status) => {
      const { api, id } = withFinding(status);
      const call = api.call('findingAction', { params: { finding_id: id }, body: { action, note: null } });
      if (userActionAllowed(action, status)) await expect(call).resolves.toMatchObject({ status: to });
      else await expect(call).rejects.toMatchObject({ status: 409 } satisfies Partial<ApiRequestError>);
    });
  }
});

describe('project PATCH merges like control', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['a partial github block keeps the other github fields', { github: { auto_file: false } }],
    ['a partial target keeps the start command', { target: { reset_command: 'make reset' } }],
    ['null clears', { github: null }],
    ['an array replaces', { known_limits: ['only this'] }],
  ];
  it.each(cases)('%s', async (_name, body) => {
    const api = createFixtureApi(loadBundle(), { speed: 1 });
    const before = await api.call('getProject', { params: { project_id: P } });
    const expected = deepMerge(structuredClone(before), body);
    await api.call('updateProject', { params: { project_id: P }, body: body as never });
    const after = await api.call('getProject', { params: { project_id: P } });
    expect({ ...after, updated_at: null }).toEqual({ ...expected, updated_at: null });
  });
});
