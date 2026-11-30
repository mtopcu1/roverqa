// .claude/settings.json: it parses, its allow and deny lists don't overlap, the deny list holds even where an allow
// rule is wide, and the hook allows everything the static allow list allows. `pnpm hooks:test`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decide } from '../permission-request.mjs';

const settings = JSON.parse(readFileSync(new URL('../../settings.json', import.meta.url), 'utf8'));
const { allow, ask, deny } = settings.permissions;

/**
 * Claude Code's Bash rule matching, for one simple command: `*` matches any text (spaces included), a trailing ` *`
 * also matches the bare command, and `:*` at the end is the same as ` *`. Compound commands are split before
 * matching, so the samples below are single commands.
 */
function bashRuleMatches(rule, command) {
  const m = /^Bash\((.*)\)$/s.exec(rule);
  if (!m) return false;
  let pattern = m[1];
  if (pattern.endsWith(':*')) pattern = `${pattern.slice(0, -2)} *`;
  const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  let source = pattern.split('*').map(esc).join('.*');
  if (pattern.endsWith(' *')) source = `${source.slice(0, -3)}(?: .*)?`;
  return new RegExp(`^${source}$`, 's').test(command);
}

const bashRules = (list) => list.filter((r) => r.startsWith('Bash('));

/** Dangerous single commands: each must hit a deny rule (so it holds even if an allow rule matches too). */
const MUST_DENY = [
  'git push --force origin claude/x',
  'git push origin claude/x --force',
  'git push --force-with-lease',
  'git push -u origin claude/x --force-with-lease',
  'git push -f origin claude/x',
  'git push -u origin claude/x -f',
  'git push -uf origin claude/x',
  'git push origin +claude/x',
  'git push -u origin claude/x +claude/y',
  'git push --mirror origin',
  'git push origin main',
  'git push -u origin claude/x main',
  'git push origin HEAD:main',
  'git push origin claude/x:refs/heads/main',
  'git push --all origin',
  'git reset --hard origin/main',
  'git reset -q --hard origin/main',
  'gh pr merge',
  'gh pr merge 12 --squash',
  'gh release create v1.0.0',
  'gh release delete v1.0.0',
  'gh workflow run release.yml',
  'gh api -X DELETE repos/o/r/git/refs/heads/x',
  'gh api repos/o/r/issues/1 --method DELETE',
  'gh api repos/o/r/issues/1 --method=DELETE',
  'gh repo delete mtopcu1/roverqa --yes',
  'rm -rf /',
  'rm -rf ~',
  'rm -rf ~/x',
  'rm -rf ../x',
  'rm -rf $HOME',
  'rm -fr /tmp/x',
  'rm -r -f /tmp/x',
  'rm -Rf /tmp/x',
  'rm --recursive --force /tmp/x',
  'rm -rf dist /etc',
  'rm -rf .',
  'sh',
  'bash',
  'bash -s -- --yes',
];

const READ_DENY = ['.env', 'deploy/.env', 'deploy/.env.local', 'certs/server.key', 'tls.pem'];

test('settings.json parses and has the expected shape', () => {
  assert.equal(settings.$schema, 'https://json.schemastore.org/claude-code-settings.json');
  for (const list of [allow, ask, deny]) {
    assert.ok(Array.isArray(list) && list.length > 0);
    for (const rule of list) assert.match(rule, /^[A-Z][A-Za-z]*\(.+\)$/s, rule);
  }
  assert.equal(new Set(allow).size, allow.length, 'no duplicate allow rules');
  assert.equal(new Set(deny).size, deny.length, 'no duplicate deny rules');
});

test('no allow rule appears in the deny or ask list', () => {
  for (const rule of allow) {
    assert.ok(!deny.includes(rule), `${rule} is in deny`);
    assert.ok(!ask.includes(rule), `${rule} is in ask`);
  }
});

test('no allow rule is wide open', () => {
  for (const rule of allow) {
    assert.doesNotMatch(rule, /^Bash\([a-z-]+( \*|:\*)?\)$/, `${rule}: name the subcommand`);
    assert.doesNotMatch(rule, /^Bash\((pnpm|git|gh|docker compose|node) \*\)$/, rule);
  }
});

test('every dangerous command hits a deny rule', () => {
  for (const cmd of MUST_DENY) {
    assert.ok(
      bashRules(deny).some((r) => bashRuleMatches(r, cmd)),
      `no deny rule matches: ${cmd}`,
    );
  }
});

test('secret files are denied to the Read tool', () => {
  for (const f of READ_DENY) {
    const base = f.split('/').pop();
    const hit = deny.some((r) => {
      const m = /^Read\(\*\*\/(.*)\)$/.exec(r);
      if (!m) return false;
      const re = new RegExp(`^${m[1].replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`);
      return re.test(base);
    });
    assert.ok(hit, `no Read deny rule for ${f}`);
  }
  assert.ok(deny.includes('Read(//root/.hermes/**)'));
});

test('the deny rules leave the routine commands alone', () => {
  const routine = [
    'git push -u origin claude/rover-qa-thing',
    'git push origin claude/fix-main-menu',
    'git push -u origin claude/feature-flags',
    'git reset --soft HEAD~1',
    'gh pr view 12',
    'gh pr create --title x --body "merge notes"',
    'rm -rf packages/control/dist',
    'rm -rf node_modules',
    'pnpm test',
  ];
  for (const cmd of routine) {
    const hit = bashRules(deny).find((r) => bashRuleMatches(r, cmd));
    assert.equal(hit, undefined, `${cmd} is denied by ${hit}`);
  }
});

test('the hook allows what every Bash allow rule allows (wildcards filled in)', () => {
  for (const rule of bashRules(allow)) {
    const command = rule.slice(5, -1).replace(/ \*$/, ' x').replace(/\*/g, 'x');
    const result = decide({ hook_event_name: 'PermissionRequest', cwd: '/work/roverqa', tool_name: 'Bash', tool_input: { command } });
    assert.equal(result?.behavior, 'allow', `${rule} → ${command}`);
  }
});

test('hooks are wired to the scripts in this directory', () => {
  const pr = settings.hooks.PermissionRequest;
  const notif = settings.hooks.Notification;
  assert.equal(pr.length, 1);
  assert.match(pr[0].hooks[0].command, /\.claude\/hooks\/permission-request\.mjs/);
  assert.equal(notif.length, 1);
  assert.equal(notif[0].matcher, 'permission_prompt');
  assert.match(notif[0].hooks[0].command, /\.claude\/hooks\/notify-boss\.mjs/);
  for (const h of [...pr[0].hooks, ...notif[0].hooks]) {
    assert.equal(h.type, 'command');
    assert.ok(h.timeout > 0 && h.timeout <= 30, 'timeouts are in seconds');
  }
});
