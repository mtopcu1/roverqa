// e2e/slot.sh: every slot gets its own compose project, image prefix and host ports, none of them shared with another
// slot, the deploy/ defaults or the scale test. Several e2e stacks can then share one Docker daemon.
// Run: pnpm --filter @roverqa/e2e test (part of `pnpm test`).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const PORT_VARS = ['ROVERQA_PORT', 'TASKBOARD_PORT', 'TASKBOARD_2_PORT', 'MOCK_VISION_PORT', 'FAKE_GITHUB_PORT'];
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** What run.sh sees after `source e2e/e2e.env; source e2e/slot.sh` for one slot. */
function slotEnv(slot) {
  const out = execFileSync('bash', ['-c', 'set -euo pipefail; set -a; source e2e/e2e.env; set +a; source e2e/slot.sh; env'], {
    cwd: root,
    env: { PATH: process.env.PATH, E2E_SLOT: String(slot) },
    encoding: 'utf8',
  });
  return Object.fromEntries(
    out
      .trim()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/** Default host ports other stacks publish: `${VAR:-<PORT>}` in deploy/ compose files, `*_PORT=` in the scale test. */
function otherStacksPorts() {
  const ports = new Set();
  for (const file of ['deploy/compose.base.yml', 'deploy/docker-compose.yml', 'deploy/two-agents.yml', 'deploy/app-inside-agent.yml']) {
    for (const m of read(file).matchAll(/\$\{[A-Z0-9_]*PORT[A-Z0-9_]*:-(\d+)\}/g)) ports.add(Number(m[1]));
  }
  for (const m of read('e2e/scale/scale.env').matchAll(/^[A-Z0-9_]*PORT=(\d+)$/gm)) ports.add(Number(m[1]));
  return ports;
}

const envs = SLOTS.map(slotEnv);

test('slot 0 is the stack as it always was', () => {
  assert.equal(envs[0].E2E_PROJECT, 'roverqa-e2e');
  const base = Object.fromEntries(
    read('e2e/e2e.env')
      .trim()
      .split('\n')
      .map((l) => l.split('=')),
  );
  for (const v of PORT_VARS) assert.equal(envs[0][v], base[v], v);
});

test('every slot has its own compose project and image prefix', () => {
  const projects = envs.map((e) => e.E2E_PROJECT);
  assert.equal(new Set(projects).size, SLOTS.length);
  for (const e of envs) {
    assert.equal(e.ROVERQA_IMAGE_PREFIX, e.E2E_PROJECT);
    assert.notEqual(e.E2E_PROJECT, 'roverqa-e2e-scale');
  }
});

test('no two slots share a host port, and none is used by deploy/ or the scale test', () => {
  const others = otherStacksPorts();
  assert.ok(others.has(8640) && others.has(8080) && others.has(18650), `parsed ${[...others]}`);
  const seen = new Map();
  for (const [slot, e] of envs.entries()) {
    for (const v of PORT_VARS) {
      const port = Number(e[v]);
      assert.ok(port > 1024 && port < 32768, `slot ${slot} ${v}=${port} outside 1025-32767 (Linux ephemeral range)`);
      assert.ok(!others.has(port), `slot ${slot} ${v}=${port} is another stack's default port`);
      assert.ok(!seen.has(port), `slot ${slot} ${v}=${port} already used by ${seen.get(port)}`);
      seen.set(port, `slot ${slot} ${v}`);
    }
  }
  assert.equal(seen.size, SLOTS.length * PORT_VARS.length);
});

test('every published port in the e2e compose files comes from a slot variable', () => {
  const files = ['deploy/compose.base.yml', 'deploy/docker-compose.yml', 'deploy/two-agents.yml', 'e2e/docker-compose.e2e.yml'];
  let published = 0;
  for (const file of files) {
    // `- "<bind>:<host port>:<container port>"`: the host port is the token right before the container port.
    for (const m of read(file).matchAll(/^\s*- "[^"]*?(\$\{[A-Z0-9_]+:-\d+\}|\d+):\d+"\s*$/gm)) {
      const hostPort = m[1];
      assert.match(
        hostPort,
        /^\$\{(ROVERQA_PORT|TASKBOARD_PORT|TASKBOARD_2_PORT|MOCK_VISION_PORT|FAKE_GITHUB_PORT):-\d+\}$/,
        `${file}: ${m[0].trim()}`,
      );
      published++;
    }
  }
  assert.equal(published, PORT_VARS.length);
});

test('anything but a single digit is refused', () => {
  for (const bad of ['10', '-1', 'rq-pc-1', '1a', ' ']) {
    assert.throws(() => slotEnv(bad), undefined, `E2E_SLOT=${JSON.stringify(bad)}`);
  }
});

test('CI maps the self-hosted runner rq-pc-<N> to slot N', () => {
  const ci = read('.github/workflows/ci.yml');
  const m = ci.match(/E2E_SLOT: \$\{\{ runner\.environment == 'self-hosted' && fromJSON\('(\{.*\})'\)\[runner\.name\] \|\| 0 \}\}/);
  assert.ok(m, 'E2E_SLOT line in .github/workflows/ci.yml');
  const table = JSON.parse(m[1]);
  assert.deepEqual(
    Object.keys(table),
    SLOTS.slice(1).map((n) => `rq-pc-${n}`),
  );
  for (const [name, slot] of Object.entries(table)) assert.equal(name, `rq-pc-${slot}`);
});
