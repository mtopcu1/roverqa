// Which pull requests count as docs-only (scripts/ci/docs-only.sh). `node --test scripts/ci/test/`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../docs-only.sh', import.meta.url));

/** Runs the classifier on these file names: true when it calls the change docs-only. */
function classify(files) {
  const r = spawnSync('bash', [SCRIPT, '--classify'], { input: files.join('\n'), encoding: 'utf8' });
  return r.status === 0;
}

test('pages, images and Markdown anywhere are docs-only', () => {
  assert.equal(classify(['docs/quickstart.md']), true);
  assert.equal(classify(['docs/img/map.png', 'docs/video/run.mp4', 'docs/reference/decisions/D12.md']), true);
  assert.equal(classify(['README.md', 'packages/agent/README.md', 'e2e/README.md']), true);
});

test('any code, config or workflow file runs everything', () => {
  assert.equal(classify(['docs/quickstart.md', 'packages/control/src/app.ts']), false);
  assert.equal(classify(['.github/workflows/ci.yml']), false);
  assert.equal(classify(['package.json']), false);
  assert.equal(classify(['README.md', 'e2e/run.sh']), false);
});

test('test snapshots in Markdown are test data, not docs', () => {
  assert.equal(classify(['packages/control/test/__snapshots__/issue-body.md']), false);
});

test('no changed files runs everything', () => {
  assert.equal(classify([]), false);
  assert.equal(classify(['']), false);
});

test('the merge queue and other events always run everything', () => {
  const env = (extra) => ({ ...process.env, GITHUB_OUTPUT: '', ...extra });
  const queue = spawnSync('bash', [SCRIPT], {
    env: env({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_HEAD_REF: 'mergify/merge-queue/abc' }),
    encoding: 'utf8',
  });
  assert.equal(queue.status, 0);
  assert.match(queue.stdout, /Merge queue: running everything/);
  const push = spawnSync('bash', [SCRIPT], { env: env({ GITHUB_EVENT_NAME: 'push' }), encoding: 'utf8' });
  assert.match(push.stdout, /Event push: running everything/);
});
