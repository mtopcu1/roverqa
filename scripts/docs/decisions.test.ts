// Run with `pnpm docs:test` (CI: the Docs workflow, docs-gen-drift job).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AREAS,
  anchor,
  compareIds,
  type Decision,
  decisionProblems,
  formatDecision,
  loadDecisions,
  parseDecision,
  renderDecisions,
} from './decisions.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DIR = join(ROOT, 'docs/reference/decisions');

const d = (over: Partial<Decision> = {}): Decision => ({
  id: 'X1',
  title: 'A decision',
  status: 'active',
  superseded_by: null,
  area: anchor(AREAS[0]),
  decision: '**A decision.** [`a.ts`]',
  reason: 'Because.',
  ...over,
});
const entry = (over: Partial<Decision> = {}) => {
  const decision = d(over);
  return { file: `${decision.id}.md`, decision };
};

describe('decision files', () => {
  it('the repo has no problems: unique ids, known areas, superseded_by points at a real decision', () => {
    expect(decisionProblems(loadDecisions(DIR))).toEqual([]);
  });

  it('decisions.md is exactly what the files generate (a hand edit fails)', () => {
    const page = readFileSync(join(ROOT, 'docs/reference/decisions.md'), 'utf8');
    expect(renderDecisions(loadDecisions(DIR).map((e) => e.decision))).toBe(page);
    expect(renderDecisions(loadDecisions(DIR).map((e) => e.decision))).not.toBe(page.replace('| D1 |', '| D1 | edited'));
  });

  it('A1 is the agent image decision, the dashboard contrast one is A6', () => {
    const byId = new Map(loadDecisions(DIR).map((e) => [e.decision.id, e.decision]));
    expect(byId.get('A1')?.area).toBe('agent-image');
    expect(byId.get('A6')?.decision).toMatch(/--text-muted/);
  });

  it('fails on a duplicate id', () => {
    const problems = decisionProblems([entry({ id: 'X1' }), { file: 'x1.md', decision: d({ id: 'x1' }) }]);
    expect(problems.join('\n')).toMatch(/duplicate id/);
  });

  it('fails on a superseded_by that does not exist, or a superseded decision without one', () => {
    expect(decisionProblems([entry({ status: 'superseded', superseded_by: 'X9' })]).join('\n')).toMatch(/X9 does not exist/);
    expect(decisionProblems([entry({ status: 'superseded' })]).join('\n')).toMatch(/superseded_by is empty/);
    expect(decisionProblems([entry({ superseded_by: 'X2' }), entry({ id: 'X2' })]).join('\n')).toMatch(/status is active/);
    expect(decisionProblems([entry({ status: 'superseded', superseded_by: 'X2' }), entry({ id: 'X2' })])).toEqual([]);
  });

  it('fails on an unknown area, a bad id or a file name that is not the id', () => {
    expect(decisionProblems([entry({ area: 'nowhere' })]).join('\n')).toMatch(/unknown area/);
    expect(decisionProblems([{ file: 'X1.md', decision: d({ id: 'x-1' }) }]).join('\n')).toMatch(/not of the form/);
    expect(decisionProblems([{ file: 'X2.md', decision: d() }]).join('\n')).toMatch(/file name must be X1\.md/);
  });

  it('a file round-trips, pipes are escaped in the table, and superseded rows say by what', () => {
    const one = d({ decision: 'Uses `a || b`.', status: 'superseded', superseded_by: 'X2' });
    expect(parseDecision('X1.md', formatDecision(one))).toEqual(one);
    const page = renderDecisions([one, d({ id: 'X2' })]);
    expect(page).toContain('| X1 | Uses `a \\|\\| b`. *Superseded by X2.* | Because. |');
  });

  it('links in a file are relative to decisions/ and lose one ../ on the page', () => {
    const one = d({ decision: 'See [ids](../screen-identity.md), [ci](../../../CONTRIBUTING.md#ci) and [x](https://x.test/a).' });
    expect(decisionProblems([{ file: 'X1.md', decision: one }])).toEqual([]);
    expect(renderDecisions([one])).toContain(
      '| X1 | See [ids](screen-identity.md), [ci](../../CONTRIBUTING.md#ci) and [x](https://x.test/a). |',
    );
    expect(decisionProblems([entry({ decision: 'See [ids](screen-identity.md).' })]).join('\n')).toMatch(
      /link screen-identity\.md must be relative to docs\/reference\/decisions\//,
    );
  });

  it('rejects a malformed file', () => {
    expect(() => parseDecision('X1.md', 'no front matter')).toThrow(/X1\.md: missing front matter/);
    expect(() => parseDecision('X1.md', '---\nid: X1\n---\n\n## Decision\n\nA\n')).toThrow(/## Reason/);
    expect(() => parseDecision('X1.md', formatDecision(d()).replace('area:', 'owner: x\narea:'))).toThrow(/unknown front matter key/);
  });

  it('orders ids naturally and anchors headings like GitHub', () => {
    expect(['C10', 'C5b', 'C6', 'C5', 'UI12', 'UI10'].sort(compareIds)).toEqual(['C5', 'C5b', 'C6', 'C10', 'UI10', 'UI12']);
    expect(anchor('Protocol (agent ↔ control)')).toBe('protocol-agent--control');
    expect(anchor('Observability (M1 hardening), batch 2')).toBe('observability-m1-hardening-batch-2');
    expect(anchor('Steering (M1 W2)')).toBe('steering-m1-w2');
  });
});
