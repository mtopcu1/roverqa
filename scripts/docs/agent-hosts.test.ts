// Run with `pnpm docs:test`. docs/agent-hosts.md must match what control's "Add host" command and join-token route do.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const page = readFileSync(join(ROOT, 'docs/agent-hosts.md'), 'utf8');
/** The text of a `## ` section, up to the next one. */
const section = (title: string) => {
  const start = page.indexOf(`\n## ${title}\n`);
  expect(start, title).toBeGreaterThan(-1);
  const end = page.indexOf('\n## ', start + 1);
  return page.slice(start, end === -1 ? undefined : end);
};

describe('docs: agent hosts', () => {
  it("shows the supervisor image as a placeholder: the dashboard's command uses ROVERQA_HOST_IMAGE", () => {
    for (const run of page.match(/docker run -d --name roverqa-host[^`]*/g) ?? []) expect(run).toMatch(/<HOST_IMAGE>\s*$/);
    expect(section('Steps')).toContain('ROVERQA_HOST_IMAGE');
  });

  it("says before the steps that control's URL for hosts is ROVERQA_PUBLIC_URL (localhost by default)", () => {
    expect(section('Before you start')).toContain('ROVERQA_PUBLIC_URL');
  });

  it('only offers a new join token for a host that has not joined yet', () => {
    const t = section('Troubleshooting');
    expect(t).toMatch(/only while the host is \*\*pending\*\*/);
    for (const err of [
      'join failed: unknown or already used join token',
      'no host credential stored',
      'the stored host credential was unreadable',
    ]) {
      const row = t.split('\n').find((l) => l.includes(err));
      expect(row, err).toContain('Revoke & remove');
    }
  });

  it('tells you not to pick the Windows option yet', () => {
    expect(section('Other ways to run agents')).toMatch(/Windows[^\n]*don't pick it/i);
  });
});
