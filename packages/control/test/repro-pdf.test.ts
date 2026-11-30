// The repro PDF (docs/findings.md): page count = cover + one page per step, auth like the finding, cache by
// evidence hash, and the builder on its own (wrapping, unencodable characters, missing and unsupported images).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceSteps, type Finding } from '@roverqa/shared';
import { buildReproPdf, reproPdfPageCount } from '@roverqa/shared/repro-pdf';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sharedFixturesDir } from '../src/fixtures.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

type T = ReturnType<typeof testControl>;
let t: T;
const F1 = 'fnd_tb0001';

beforeAll(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
});
afterAll(() => t.close());

const get = (path: string, headers: Record<string, string> = {}) =>
  t.app.request(path, { headers: { authorization: `Bearer ${t.apiToken}`, ...headers } });

async function pages(res: Response): Promise<number> {
  return (await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))).getPageCount();
}

describe('GET /findings/{id}/repro.pdf', () => {
  it('has a cover, one page per step of the direct path, and the full path in an appendix', async () => {
    const f = t.ctl.findings.get(F1);
    const input = t.ctl.reproPdf.input(f);
    const direct = f.repro_analysis!.short_path;
    expect(input.steps).toHaveLength(direct.length + 1); // direct path steps + the symptom check
    expect(input.steps.slice(0, -1).map((s) => s.action)).toEqual(
      direct.map((s) => s.instruction.replace(/\{\{cred:[^}]+\}\}/g, '‹secret›')),
    );
    expect(input.appendix).toHaveLength(f.repro_analysis!.full_path.length);
    const want = reproPdfPageCount(input.steps, input.appendix);
    expect(want).toBeGreaterThan(input.steps.length + 1);
    const res = await get(`/api/v1/findings/${F1}/repro.pdf`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="finding-${F1}-repro.pdf"`);
    expect(res.headers.get('x-pdf-pages')).toBe(String(want));
    expect(await pages(res)).toBe(want);
  });

  it('names no credential anywhere: title, steps, expected and actual (the PDF is downloaded and committed to the issue repo)', () => {
    const f = t.ctl.findings.get(F1);
    const ref = '{{cred:admin_email}}';
    const input = t.ctl.reproPdf.input({
      ...f,
      title: `Sign-in as ${ref} shows an empty board`,
      expected: `The board for ${ref}`,
      actual: `An empty board for ${ref}`,
      symptom_check: `Is the board for ${ref} empty?`,
    });
    expect(input.finding.title).toBe('Sign-in as ‹secret› shows an empty board');
    expect(JSON.stringify(input)).not.toMatch(/\{\{cred:|admin_email/);
  });

  it('an unexplained finding (cause not found) shows its full path, with no appendix', async () => {
    const input = t.ctl.reproPdf.input(t.ctl.findings.get('fnd_tb0005'));
    expect(input.appendix).toBeNull();
    expect(input.steps.length).toBeGreaterThan(1);
  });

  it('a finding without a repro path still gets the cover and its symptom page', async () => {
    const res = await get('/api/v1/findings/fnd_tb0003/repro.pdf');
    expect(res.status).toBe(200);
    expect(await pages(res)).toBe(2);
  });

  it('needs the same auth as the finding', async () => {
    const anon = await t.app.request(`/api/v1/findings/${F1}/repro.pdf`);
    expect(anon.status).toBe(401);
    const bad = await t.app.request(`/api/v1/findings/${F1}/repro.pdf`, { headers: { authorization: 'Bearer nope' } });
    expect(bad.status).toBe(401);
    // Agent tokens are for the agent transport only.
    const agent = await t.app.request(`/api/v1/findings/${F1}/repro.pdf`, { headers: { authorization: `Bearer ${t.agentToken}` } });
    expect(agent.status).toBe(401);
    expect((await get('/api/v1/findings/fnd_nothere1/repro.pdf')).status).toBe(404);
    expect((await get('/api/v1/findings/not-an-id/repro.pdf')).status).toBe(400);
  });

  it('is cached by evidence hash and answers If-None-Match with 304', async () => {
    const first = await get(`/api/v1/findings/${F1}/repro.pdf`);
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    const before = t.ctl.reproPdf.builds;
    const again = await get(`/api/v1/findings/${F1}/repro.pdf`);
    expect(again.headers.get('etag')).toBe(etag);
    expect(Buffer.from(await again.arrayBuffer()).equals(Buffer.from(await first.arrayBuffer()))).toBe(true);
    expect(t.ctl.reproPdf.builds).toBe(before); // served from the cache
    const cond = await get(`/api/v1/findings/${F1}/repro.pdf`, { 'if-none-match': etag });
    expect(cond.status).toBe(304);
    // Other evidence (a new title) → another hash.
    const f = t.ctl.findings.get(F1);
    expect(t.ctl.reproPdf.hash(t.ctl.reproPdf.input({ ...f, title: `${f.title}!` }))).not.toBe(etag.slice(1, -1));
  });
});

describe('buildReproPdf', () => {
  const f = (): Finding => fixtures().findings.find((x) => x.id === F1)!;
  const png = (sha: string) => {
    try {
      return new Uint8Array(readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`)));
    } catch {
      return null;
    }
  };
  const cover = {
    area: 'tasks',
    screen: 'Tasks › New task',
    environment: null,
    run: 'run #2',
    date: '2026-11-20T10:00:00Z',
    link: null,
    issue: null,
  };

  it('page count = steps + cover, with before/after, long text, odd characters and missing images', async () => {
    const steps = evidenceSteps(f());
    steps[0] = { ...steps[0]!, action: `${'Very long instruction '.repeat(40)} 🚀 漢字 ‹secret›`, image: null };
    steps[1] = { ...steps[1]!, image: { ...steps.at(-1)!.image!, mime: 'image/webp' } }; // not embeddable: a note instead
    expect(steps.at(-1)!.before).not.toBeNull();
    const bytes = await buildReproPdf({ finding: { ...f(), status: 'filed' }, cover, steps, readImage: png });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(reproPdfPageCount(steps));
    expect(doc.getTitle()).toBe(`Repro: ${f().title}`);
  });

  it('lists a long full path over several appendix pages, its marks under each step', async () => {
    const steps = evidenceSteps(f());
    const appendix = Array.from({ length: 23 }, (_, i) => ({
      n: i + 1,
      action: `${'Open the menu and pick the next item '.repeat(i % 3 ? 1 : 6)}${i}`,
      note: i === 4 ? 'cause, verified: the filter needs a label' : null,
    }));
    const bytes = await buildReproPdf({ finding: f(), cover, steps, appendix, readImage: png });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1 + steps.length + 3);
    expect(reproPdfPageCount(steps, appendix)).toBe(1 + steps.length + 3);
  });

  it('is byte-identical for the same input', async () => {
    const input = { finding: f(), cover, steps: evidenceSteps(f()), readImage: png };
    expect(Buffer.from(await buildReproPdf(input)).equals(Buffer.from(await buildReproPdf(input)))).toBe(true);
  });
});
