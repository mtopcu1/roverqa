// Dedupe keeps different bugs apart. One stored finding (the head) and one new report per row: each row changes one
// thing about the report, and every rule that tells two bugs apart must keep it separate. The last rows are the same
// bug and merge. The symptom text is the same in every row (same dedupe_key, score 1) unless the row is about the
// symptom, so a row only passes when its own rule holds.
import type { Finding } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Dedupe } from '../src/findings/dedupe.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const THRESHOLD = 0.92;
const HEAD = 'fnd_tb0001'; // filed, on the new-task dialog, reported on an act:Tap step
let t: ReturnType<typeof testControl>;
let dedupe: Dedupe;
let head: Finding;

/** A copy of the head's reported step with another id, tool and acted-on element. */
function step(id: string, tool: string, element: string, actionType = 'Tap'): string {
  t.ctl.db.exec('DROP TABLE IF EXISTS temp.s');
  t.ctl.db.prepare('CREATE TEMP TABLE s AS SELECT * FROM steps WHERE id = ?').run(head.reported_step_id);
  t.ctl.db
    .prepare('UPDATE temp.s SET id = ?, seq = seq + 100000 + (SELECT COUNT(*) FROM steps), tool = ?, instruction = ?, substeps_json = ?')
    .run(id, tool, element, JSON.stringify(tool === 'act' ? [{ kind: 'action', action_type: actionType, locate_prompt: element }] : []));
  t.ctl.db.exec('INSERT INTO steps SELECT * FROM temp.s; DROP TABLE temp.s');
  return id;
}

beforeAll(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
  head = t.ctl.findings.get(HEAD);
  dedupe = new Dedupe(t.ctl.db, t.ctl.mapProvider, t.ctl.embedder);
  step('stp_dd_scroll', 'scroll', 'scroll down');
  step('stp_dd_input', 'act', 'the Title field', 'Input');
  step('stp_dd_delete', 'act', 'the Delete button');
  step('stp_dd_signout', 'act', 'Sign out in the user menu');
});
afterAll(() => t.close());

/** A later report of the head's bug, with `change` applied; `headChange` changes the stored head the same way. */
async function match(change: Partial<Finding>, headChange: Partial<Finding> = {}) {
  const report: Finding = {
    ...head,
    id: 'fnd_ddreport1',
    status: 'repro_queued',
    reported_at: '2026-11-25T10:00:00.000Z',
    duplicate_of: null,
    ...change,
  };
  const load = (id: string) => (id === HEAD ? { ...t.ctl.findings.get(id), ...headChange } : t.ctl.findings.get(id));
  return dedupe.find(report, THRESHOLD, load);
}

describe('dedupe keeps a different bug separate', () => {
  it('on another screen', async () => {
    expect(await match({ screen_id: 'scr_taskdetail' })).toBeNull();
  });

  it('with another kind (a slow response is not the bug on that screen)', async () => {
    expect(await match({ kind: 'slow_response' })).toBeNull();
  });

  it('with another trigger type (scroll vs tap, input vs tap)', async () => {
    expect(await match({ reported_step_id: 'stp_dd_scroll' })).toBeNull();
    expect(await match({ reported_step_id: 'stp_dd_input' })).toBeNull();
  });

  it('a change symptom after an action on another element', async () => {
    expect(
      await match(
        { symptom_kind: 'change', reported_step_id: 'stp_dd_signout' },
        { symptom_kind: 'change', reported_step_id: 'stp_dd_delete' },
      ),
    ).toBeNull();
  });

  it('with another symptom kind (static vs change)', async () => {
    expect(await match({ symptom_kind: 'change' })).toBeNull();
  });

  it('with a dissimilar symptom on the same screen and trigger', async () => {
    expect(
      await match({
        dedupe_key: 'ffffffffffffffff',
        title: 'The dialog footer overlaps the keyboard on narrow windows',
        actual: 'Two buttons are hidden behind the on-screen keyboard.',
      }),
    ).toBeNull();
  });
});

describe('dedupe merges the same bug', () => {
  it('the same screen, trigger and symptom', async () => {
    expect(await match({})).toEqual({ original_id: HEAD, rule: 'same_screen_symptom', score: 1 });
  });

  it('a change symptom after the same element, described another way', async () => {
    const m = await match(
      { symptom_kind: 'change', reported_step_id: 'stp_dd_delete' },
      { symptom_kind: 'change', reported_step_id: 'stp_dd_delete' },
    );
    expect(m?.original_id).toBe(HEAD);
  });

  it('a reworded symptom close enough by embedding', async () => {
    const m = await match({ dedupe_key: 'ffffffffffffffff', title: `${head.title}!`, actual: head.actual });
    expect(m?.original_id).toBe(HEAD);
    expect(m!.score).toBeGreaterThanOrEqual(THRESHOLD);
  });
});
