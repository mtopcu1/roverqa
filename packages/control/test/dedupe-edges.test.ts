// Dedupe at its edges: which screens count as the same trigger screen, what a trigger is, when two elements are the
// same, the threshold boundary, which original wins, duplicate chains, unmerged clusters and the embedded text.
// Each test starts from the seeded fixture project; the head is a filed bug on the new-task dialog.
import type { Finding, FindingStatus } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cosine } from '../src/embedder/index.js';
import { Dedupe } from '../src/findings/dedupe.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const THRESHOLD = 0.92;
const HEAD = 'fnd_tb0001'; // filed, on scr_tasknew (tasks / dialog / "new task"), reported on an act:Tap step
let t: ReturnType<typeof testControl>;
let dedupe: Dedupe;
let head: Finding;

beforeEach(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
  head = t.ctl.findings.get(HEAD);
  dedupe = new Dedupe(t.ctl.db, t.ctl.mapProvider, t.ctl.embedder);
});
afterEach(() => t.close());

/** Copy a row of `table` under a new id, with `change` applied to its columns. */
function copyRow(table: string, from: string, id: string, change: Record<string, unknown> = {}): string {
  const sets = ['id = @id', ...Object.keys(change).map((k) => `${k} = @${k}`)].join(', ');
  t.ctl.db.exec('DROP TABLE IF EXISTS temp.c');
  t.ctl.db.prepare(`CREATE TEMP TABLE c AS SELECT * FROM ${table} WHERE id = ?`).run(from);
  if (table === 'findings') t.ctl.db.exec('UPDATE temp.c SET rowid = NULL');
  t.ctl.db.prepare(`UPDATE temp.c SET ${sets}`).run({ id, ...change });
  t.ctl.db.exec(`INSERT INTO ${table} SELECT * FROM temp.c; DROP TABLE temp.c`);
  return id;
}

/** Another screen with the given identity key. */
const screen = (id: string, from: string) => copyRow('screens', from, id);

/** A stored finding like the head, with `change` applied (column names). */
const finding = (id: string, change: Record<string, unknown> = {}) => copyRow('findings', HEAD, id, change);

/** A stored step like the head's reported step, with this tool, instruction and substeps. */
function step(id: string, tool: string, instruction: string | null, substeps: object[]): string {
  return copyRow('steps', head.reported_step_id!, id, {
    seq: 900000 + (t.ctl.db.prepare('SELECT COUNT(*) AS n FROM steps').get() as { n: number }).n,
    tool,
    instruction,
    substeps_json: JSON.stringify(substeps),
  });
}
const tap = (element: string) => [{ index: 0, kind: 'action', status: 'finished', action_type: 'Tap', locate_prompt: element }];

/** A new report of the head's bug, with `change` applied. */
const report = (change: Partial<Finding> = {}): Finding => ({
  ...head,
  id: 'fnd_edreport1',
  status: 'repro_queued',
  reported_at: '2026-11-25T10:00:00.000Z',
  duplicate_of: null,
  ...change,
});

const find = (f: Finding, threshold = THRESHOLD, targets?: readonly FindingStatus[]) =>
  dedupe.find(f, threshold, (id) => t.ctl.findings.get(id), targets);

const symptom = (f: Pick<Finding, 'title' | 'actual'>) => `${f.title}. ${f.actual}`;
async function similarity(a: string, b: string): Promise<number> {
  const [va, vb] = await t.ctl.embedder.embed([a, b]);
  return cosine(va!, vb!);
}

describe('the trigger screen', () => {
  it('another screen with the same identity key (area, kind, overlay) is the same trigger screen', async () => {
    screen('scr_tasknew2', 'scr_tasknew');
    expect(await find(report({ screen_id: 'scr_tasknew2' }))).toEqual({ original_id: HEAD, rule: 'same_screen_symptom', score: 1 });
  });

  it('the same holds for screens without an overlay', async () => {
    screen('scr_taskdetail2', 'scr_taskdetail');
    finding('fnd_eddetail', { screen_id: 'scr_taskdetail' });
    expect((await find(report({ screen_id: 'scr_taskdetail2' })))?.original_id).toBe('fnd_eddetail');
  });

  it('a report without a screen never clusters', async () => {
    expect(await find(report({ screen_id: null }))).toBeNull();
  });
});

describe('the trigger', () => {
  it('is the last action of an act step: its type and the element it acted on', () => {
    step('stp_edact', 'act', 'click Save', [
      { index: 0, kind: 'locate', status: 'finished', locate_prompt: 'the Title field' },
      ...tap('the Save button').map((s) => ({ ...s, index: 1 })),
      { index: 2, kind: 'error', status: 'failed', error: 'screenshot timed out' },
    ]);
    expect(dedupe.trigger({ reported_step_id: 'stp_edact' })).toEqual({ type: 'act:Tap', element: 'the Save button' });
  });

  it('an act step without an action is act:unknown on its instruction', () => {
    step('stp_ednoaction', 'act', 'click Save', []);
    expect(dedupe.trigger({ reported_step_id: 'stp_ednoaction' })).toEqual({ type: 'act:unknown', element: 'click Save' });
  });

  it('another tool is its own type', () => {
    step('stp_edscroll', 'scroll', 'scroll down', []);
    expect(dedupe.trigger({ reported_step_id: 'stp_edscroll' })).toEqual({ type: 'scroll', element: 'scroll down' });
  });

  it('a step that is not stored is unknown', () => {
    expect(dedupe.trigger({ reported_step_id: 'stp_missing' })).toEqual({ type: null, element: null });
  });

  it('a static symptom clusters whatever element the trigger acted on', async () => {
    step('stp_edsignout', 'act', 'Sign out in the user menu', tap('Sign out in the user menu'));
    expect((await find(report({ reported_step_id: 'stp_edsignout' })))?.original_id).toBe(HEAD);
  });

  it('an unknown trigger is no objection, for a static or a change symptom', async () => {
    expect((await find(report({ reported_step_id: 'stp_missing' })))?.original_id).toBe(HEAD);
    finding('fnd_edchange', { symptom_kind: 'change' });
    expect((await find(report({ symptom_kind: 'change', reported_step_id: 'stp_missing' })))?.original_id).toBe('fnd_edchange');
  });
});

describe('a change symptom: the same element', () => {
  /** A stored change finding triggered on element `a` and a new report triggered on element `b`. */
  function pair(a: string, b: string): Finding {
    step('stp_eda', 'act', a, tap(a));
    step('stp_edb', 'act', b, tap(b));
    finding('fnd_edchange', { symptom_kind: 'change', reported_step_id: 'stp_eda' });
    return report({ symptom_kind: 'change', reported_step_id: 'stp_edb' });
  }

  // Threshold 1: only descriptions that are equal after normalising count as the same element.
  it.each([
    ['the Delete button', 'Delete button'],
    ['Delete a button', 'Delete button'],
    ['the Delete-button!', 'Delete button'],
    ['DELETE   button', 'delete button'],
  ])('"%s" and "%s" are the same element', async (a, b) => {
    expect((await find(pair(a, b), 1))?.original_id).toBe('fnd_edchange');
  });

  it.each([
    ['Save draft', 'Saved raft'],
    ['Delete 1', 'Delete 2'],
  ])('"%s" and "%s" are different elements', async (a, b) => {
    expect(await find(pair(a, b), 1)).toBeNull();
  });

  it('descriptions exactly at the threshold are the same element', async () => {
    const at = await similarity('the Delete button', 'Delete task button');
    expect(at).toBeLessThan(1);
    expect((await find(pair('the Delete button', 'Delete task button'), at))?.original_id).toBe('fnd_edchange');
  });
});

describe('the symptom', () => {
  it('a reworded symptom exactly at the threshold clusters', async () => {
    const r = report({ dedupe_key: 'ffffffffffffffff', title: `${head.title} again` });
    const at = await similarity(symptom(r), symptom(head));
    expect(at).toBeLessThan(1);
    expect(await find(r, at)).toEqual({ original_id: HEAD, rule: 'same_screen_symptom', score: at });
  });

  // The head has the report's symptom exactly; the other original is a reworded one, reported before or after it.
  it.each([
    ['after', '2026-11-21T00:00:00.000Z'],
    ['before', '2026-11-19T00:00:00.000Z'],
  ])('the closest original wins over a looser one reported %s it', async (_, at) => {
    finding('fnd_edloose', { dedupe_key: 'eeeeeeeeeeeeeeee', title: `${head.title} again`, reported_at: at });
    expect(await find(report(), 0.5)).toEqual({ original_id: HEAD, rule: 'same_screen_symptom', score: 1 });
  });

  it('a slow response matches by its dedupe key, as the same screen symptom', async () => {
    finding('fnd_edslow', { kind: 'slow_response', dedupe_key: 'slowkey0001' });
    expect(await find(report({ kind: 'slow_response', dedupe_key: 'slowkey0001' }))).toEqual({
      original_id: 'fnd_edslow',
      rule: 'same_screen_symptom',
      score: 1,
    });
  });
});

describe('duplicate chains', () => {
  it('root follows duplicate_of to the finding that owns the bug', () => {
    finding('fnd_edmid', { status: 'duplicate', duplicate_of: HEAD });
    finding('fnd_edleaf', { status: 'duplicate', duplicate_of: 'fnd_edmid' });
    expect(dedupe.root('fnd_edleaf')).toBe(HEAD);
    expect(dedupe.root(HEAD)).toBe(HEAD);
  });

  it('an unknown id is its own root', () => {
    expect(dedupe.root('fnd_missing')).toBe('fnd_missing');
  });

  it('a duplicate cycle ends on one of its findings', () => {
    finding('fnd_edcyc1', { status: 'duplicate' });
    finding('fnd_edcyc2', { status: 'duplicate', duplicate_of: 'fnd_edcyc1' });
    t.ctl.db.prepare('UPDATE findings SET duplicate_of = ? WHERE id = ?').run('fnd_edcyc2', 'fnd_edcyc1');
    expect(['fnd_edcyc1', 'fnd_edcyc2']).toContain(dedupe.root('fnd_edcyc1'));
  });

  it('a match points at the root of the original', async () => {
    t.ctl.db.prepare('UPDATE findings SET reported_at = ? WHERE id = ?').run('2026-11-22T00:00:00.000Z', HEAD);
    finding('fnd_edmember', { status: 'confirmed', duplicate_of: HEAD, reported_at: '2026-11-21T00:00:00.000Z' });
    expect((await find(report(), THRESHOLD, ['confirmed']))?.original_id).toBe(HEAD);
  });
});

describe('unmerged clusters', () => {
  it('a report unmerged from a cluster joins none of its findings', async () => {
    finding('fnd_edmember', { status: 'confirmed', duplicate_of: HEAD, reported_at: '2026-11-21T00:00:00.000Z' });
    expect(await find(report({ unmerged_from: [HEAD] }))).toBeNull();
  });
});

describe('the embedded text', () => {
  const intent = 'click Save with an empty title';

  it('names the screen by its identity key, the symptom and the trigger step of the repro path', () => {
    expect(dedupe.embeddingText(head)).toBe(`screen: tasks dialog new task | symptom: ${symptom(head)} | intent: ${intent}`);
    expect(dedupe.embeddingText({ ...head, screen_id: 'scr_taskdetail' })).toBe(
      `screen: tasks detail | symptom: ${symptom(head)} | intent: ${intent}`,
    );
  });

  it('an unknown screen is "unknown screen"', () => {
    for (const screen_id of [null, 'scr_missing'])
      expect(dedupe.embeddingText({ ...head, screen_id })).toBe(`screen: unknown screen | symptom: ${symptom(head)} | intent: ${intent}`);
  });

  it('the intent is the last trigger step, else the last reported line, else empty', () => {
    const [first, second] = head.repro_path;
    const intentOf = (f: Partial<Finding>) => dedupe.embeddingText({ ...head, ...f }).split(' | intent: ')[1];
    expect(
      intentOf({
        repro_path: [
          { ...first!, trigger: true },
          { ...second!, trigger: false },
        ],
      }),
    ).toBe(first!.instruction);
    expect(intentOf({ repro_path: [], reported_steps: 'Opened Tasks.\nClicked New task.\nClicked Save.' })).toBe('Clicked Save.');
    expect(intentOf({ repro_path: [], reported_steps: '' })).toBe('');
  });
});
