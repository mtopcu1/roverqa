// Run with `pnpm docs:test`. Commands and dashboard paths in the docs must work as written: compose commands name
// their file, the agent image's doctor runs without a stack, and **Settings → X** names a real Settings section.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

/** User docs: README.md and docs/**, without the decision records (history, quoted as it was). */
function docs(dir = 'docs', out: string[] = ['README.md']): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (p !== 'docs/reference/decisions') docs(p, out);
    } else if (e.name.endsWith('.md') && p !== 'docs/reference/decisions.md') out.push(p);
  }
  return out;
}
const DOCS = docs();

/** Lines inside fenced code blocks, with file and line number. */
function fenced(): { where: string; line: string }[] {
  const out: { where: string; line: string }[] = [];
  for (const f of DOCS) {
    let inside = false;
    read(f)
      .split('\n')
      .forEach((line, i) => {
        // nosemgrep: regex_dos -- constant, anchored, single quantifier: linear
        if (/^\s*```/.test(line)) inside = !inside;
        else if (inside) out.push({ where: `${f}:${i + 1}`, line });
      });
  }
  return out;
}

/** The Settings sections the dashboard shows (packages/dashboard/src/pages/settings/common.tsx). */
const SECTIONS = [...read('packages/dashboard/src/pages/settings/common.tsx').matchAll(/\['[a-z]+', '([^']+)'\]/g)].map((m) => m[1]!);
// Other products' own Settings pages that the docs send people to.
const ELSEWHERE = ['General', 'Applications', 'Developer settings', 'Actions', 'Resources'];

describe('docs: commands', () => {
  it('every docker compose command in a code block names its file with -f (there is no compose file at the repo root)', () => {
    const bad = fenced().filter(({ line }) => /docker compose (?!-f\b)(?!version\b)[a-z]/.test(line));
    expect(bad).toEqual([]);
  });

  it('docker compose ps lists stopped containers too (-a), so one-shot services such as bootstrap show', () => {
    const bad = fenced().filter(({ line }) => /docker compose(?: -f \S+)* ps\b(?! (-a|--all)\b)/.test(line));
    expect(bad).toEqual([]);
  });

  it("runs the agent image's doctor with a placeholder token, so it doesn't wait for a stack's token file", () => {
    const bad: string[] = [];
    for (const f of DOCS)
      for (const m of read(f).matchAll(/docker run [^`\n]*<AGENT_IMAGE> doctor/g))
        if (!/ROVERQA_AGENT_TOKEN=\S+/.test(m[0]) || !m[0].includes('ROVERQA_DOCTOR_PER_JOB=1')) bad.push(`${f}: ${m[0]}`);
    expect(bad).toEqual([]);
  });
});

describe('docs: dashboard paths', () => {
  it('reads the section list', () => {
    expect(SECTIONS).toContain('Agents & hosts');
  });

  it('**Settings → X** in the docs names a real Settings section', () => {
    const bad: string[] = [];
    for (const f of DOCS)
      for (const m of read(f).matchAll(/\*\*Settings (?:→|›) ([^*]+)\*\*/g)) {
        const path = m[1]!;
        if (![...SECTIONS, ...ELSEWHERE].some((s) => path === s || path.startsWith(`${s} →`) || path.startsWith(`${s} ›`)))
          bad.push(`${f}: ${m[0]}`);
      }
    expect(bad).toEqual([]);
  });

  it('Settings paths in the deploy files name a real Settings section', () => {
    const bad: string[] = [];
    const files = readdirSync(join(ROOT, 'deploy')).filter((n) => /\.(ya?ml|mjs)$/.test(n));
    for (const f of ['deploy/.env.example', ...files.map((n) => `deploy/${n}`)])
      for (const m of read(f).matchAll(/Settings (?:→|›) (.*)$/gm))
        if (!SECTIONS.some((s) => m[1]!.startsWith(s))) bad.push(`${f}: ${m[0]}`);
    expect(bad).toEqual([]);
  });
});
