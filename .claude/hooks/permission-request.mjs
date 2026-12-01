#!/usr/bin/env node
// PermissionRequest hook for Claude Code sessions on this repo (wired in .claude/settings.json).
//
// Claude Code runs it when it is about to show a permission prompt. It reads the hook JSON on stdin and answers:
//   allow       only what the allow list in .claude/settings.json covers, plus read-only variants of it
//               (`| head`, `2>&1`, `>/dev/null`, `docker compose -p <NAME> ps`);
//   deny        the dangerous patterns (force push, push to main, merge, release, secrets, curl | sh, rm -rf outside
//               the working tree), with a reason the model can act on;
//   nothing     everything else: the normal prompt appears.
// One dangerous part of a compound command denies all of it; an allowed command with anything extra is not allowed.
// Any internal error means no decision, never an allow. Node 22, stdlib only.
import { basename, isAbsolute, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------------------------
// Shell lexer: enough of POSIX sh to split a command into simple commands and see what each one runs.
// ---------------------------------------------------------------------------------------------------------------

class ParseError extends Error {}

const OPERATORS = ['&&', '||', ';;', '|&', ';', '|', '&', '\n', '(', ')'];
const REDIRECT_RE = /^(\d*)(&>>|&>|>>|>&|<&|<<<|<<-|<<|<>|>\||>|<)/;

/**
 * Lexes `src` into a list of items: { op } for operators, { word } for words. A word is
 * { value, dynamic, glob, tilde } where value has quotes removed, and dynamic is true when it contains an expansion
 * ($VAR, $(...), backticks) whose value the hook cannot know. The text inside every substitution is returned in
 * `subs` so the caller can check it too.
 */
function lex(src) {
  const items = [];
  const subs = [];
  const flags = { heredoc: false, processSub: false };
  let i = 0;
  const n = src.length;

  /** Reads a balanced $( ... ) / <( ... ) body starting after the opening paren; returns [body, nextIndex]. */
  function readParen(start) {
    let depth = 1;
    let j = start;
    while (j < n) {
      const c = src[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === "'") {
        const end = src.indexOf("'", j + 1);
        if (end < 0) throw new ParseError('unbalanced quote');
        j = end + 1;
        continue;
      }
      if (c === '"') {
        j = readDouble(j + 1, null);
        continue;
      }
      if (c === '`') {
        j = readBacktick(j + 1, null);
        continue;
      }
      if (c === '(') depth++;
      if (c === ')') {
        depth--;
        if (depth === 0) return [src.slice(start, j), j + 1];
      }
      j++;
    }
    throw new ParseError('unbalanced parenthesis');
  }

  function readBacktick(start, word) {
    let j = start;
    let body = '';
    while (j < n && src[j] !== '`') {
      if (src[j] === '\\' && j + 1 < n) {
        body += src[j + 1];
        j += 2;
        continue;
      }
      body += src[j];
      j++;
    }
    if (j >= n) throw new ParseError('unbalanced backtick');
    subs.push(body);
    if (word) {
      word.dynamic = true;
      word.subs.push(body);
    }
    return j + 1;
  }

  /** Reads `$...` at src[j] === '$'; appends to word; returns next index. */
  function readDollar(j, word) {
    const next = src[j + 1];
    if (next === '(') {
      const [body, end] = readParen(j + 2);
      const inner = body.startsWith('(') && body.endsWith(')') ? body.slice(1, -1) : body;
      subs.push(inner);
      if (word) {
        word.dynamic = true;
        word.subs.push(inner);
      }
      return end;
    }
    if (next === '{') {
      const end = src.indexOf('}', j + 2);
      if (end < 0) throw new ParseError('unbalanced brace');
      if (word) {
        word.dynamic = true;
        word.value += src.slice(j, end + 1);
      }
      return end + 1;
    }
    if (next === "'") {
      // $'...' ANSI-C quoting: escapes we don't decode, so the value is unknown.
      const end = src.indexOf("'", j + 2);
      if (end < 0) throw new ParseError('unbalanced quote');
      if (word) {
        word.dynamic = true;
        word.value += src.slice(j + 2, end);
      }
      return end + 1;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/.exec(src.slice(j + 1));
    if (m) {
      if (word) {
        word.dynamic = true;
        word.value += `$${m[0]}`;
      }
      return j + 1 + m[0].length;
    }
    if (word) word.value += '$';
    return j + 1;
  }

  function readDouble(start, word) {
    let j = start;
    while (j < n && src[j] !== '"') {
      const c = src[j];
      if (c === '\\' && j + 1 < n) {
        const e = src[j + 1];
        if ('$`"\\\n'.includes(e)) {
          if (word && e !== '\n') word.value += e;
        } else if (word) word.value += c + e;
        j += 2;
        continue;
      }
      if (c === '$') {
        j = readDollar(j, word);
        continue;
      }
      if (c === '`') {
        j = readBacktick(j + 1, word);
        continue;
      }
      if (word) word.value += c;
      j++;
    }
    if (j >= n) throw new ParseError('unbalanced quote');
    return j + 1;
  }

  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\\' && src[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === '#') {
      // A comment runs to the end of the line.
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // Process substitution <( ... ) and >( ... ): a word whose content is a command.
    if ((c === '<' || c === '>') && src[i + 1] === '(') {
      const [body, end] = readParen(i + 2);
      subs.push(body);
      flags.processSub = true;
      items.push({ word: { value: `${c}(…)`, dynamic: true, glob: false, tilde: false, subs: [body] } });
      i = end;
      continue;
    }
    const redir = REDIRECT_RE.exec(src.slice(i));
    if (redir) {
      if (redir[2].startsWith('<<') && redir[2] !== '<<<') flags.heredoc = true;
      items.push({ op: 'redirect', fd: redir[1], redirect: redir[2] });
      i += redir[0].length;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      items.push({ op });
      i += op.length;
      continue;
    }
    // A word.
    const word = { value: '', dynamic: false, glob: false, tilde: c === '~', subs: [] };
    while (i < n) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\n') break;
      if (OPERATORS.some((o) => o !== '\n' && src.startsWith(o, i))) break;
      if (ch === '<' || ch === '>') break;
      if (ch === '\\') {
        if (i + 1 >= n) throw new ParseError('trailing backslash');
        if (src[i + 1] !== '\n') word.value += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === "'") {
        const end = src.indexOf("'", i + 1);
        if (end < 0) throw new ParseError('unbalanced quote');
        word.value += src.slice(i + 1, end);
        i = end + 1;
        continue;
      }
      if (ch === '"') {
        i = readDouble(i + 1, word);
        continue;
      }
      if (ch === '$') {
        i = readDollar(i, word);
        continue;
      }
      if (ch === '`') {
        i = readBacktick(i + 1, word);
        continue;
      }
      if ('*?['.includes(ch)) word.glob = true;
      word.value += ch;
      i++;
    }
    items.push({ word });
  }
  return { items, subs, flags };
}

/**
 * Splits lexed items into simple commands. Each command: { words, redirects: [{fd, op, target}], sepBefore,
 * sepAfter }. Parentheses and braces become a `group` flag: their content is still split and checked.
 */
function splitCommands(items) {
  const commands = [];
  let cur = null;
  let sep = null;
  let grouped = false;
  const start = () => {
    cur = { words: [], redirects: [], sepBefore: sep, sepAfter: null };
  };
  const finish = (op) => {
    if (cur && (cur.words.length || cur.redirects.length)) {
      cur.sepAfter = op;
      commands.push(cur);
    }
    cur = null;
    sep = op;
  };
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (it.op === 'redirect') {
      if (!cur) start();
      const next = items[k + 1];
      if (!next?.word) throw new ParseError('redirect without a target');
      cur.redirects.push({ fd: it.fd, op: it.redirect, target: next.word });
      k++;
      continue;
    }
    if (it.op) {
      if (it.op === '(' || it.op === ')') grouped = true;
      finish(it.op === '(' || it.op === ')' ? ';' : it.op);
      continue;
    }
    if (!cur) start();
    if (cur.words.length === 0 && (it.word.value === '{' || it.word.value === '}') && !it.word.dynamic) {
      grouped = true;
      continue;
    }
    cur.words.push(it.word);
  }
  finish(null);
  return { commands, grouped };
}

// ---------------------------------------------------------------------------------------------------------------
// Deny rules.
// ---------------------------------------------------------------------------------------------------------------

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'ash', 'busybox']);
const FETCHERS = new Set(['curl', 'wget']);
const PROTECTED_BRANCHES = new Set(['main', 'master']);

const REASONS = {
  force: 'Force pushes are blocked in this repo. Push new commits instead (merge or rebase onto origin/main locally first).',
  pushMain: 'Pushing to main is blocked: sessions push their own claude/<NAME> branch and open a pull request; a maintainer merges.',
  resetMain: '`git reset --hard origin/main` is blocked: it throws away local work. Use `git merge origin/main` or ask a maintainer.',
  merge: 'Merging pull requests is blocked for sessions: a maintainer merges through the merge queue. Leave the PR open.',
  release: 'Releases are made by a maintainer through release-please. Sessions never create, edit or delete releases.',
  workflow: 'Starting workflows by hand is blocked. Push a commit to re-run CI, or ask a maintainer.',
  apiDelete: '`gh api` DELETE requests are blocked. Ask a maintainer to make this change.',
  apiWrite: 'This `gh api` call would merge, release or dispatch a workflow, which is blocked for sessions. Ask a maintainer.',
  repoDelete: 'Deleting a repository is blocked.',
  secret:
    'Reading secret files (.env*, *.key, *.pem, the maintainer secrets directory) is blocked. Use .env.example or ask for the value you need.',
  pipeShell: 'Piping a download into a shell is blocked. Download the script, read it, and run it as a separate step that can be reviewed.',
  rm: 'Recursive delete outside the working tree (or of the whole tree) is blocked. Delete specific paths inside the repository instead.',
};

/** Strips wrappers (sudo, env, command, timeout, xargs, ...) and assignments; returns the words that run. */
function unwrap(words) {
  let w = words.slice();
  for (let guard = 0; guard < 10 && w.length; guard++) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].value) && !w[0].tilde) w = w.slice(1);
    if (!w.length) break;
    const name = basename(w[0].value);
    if (name === 'sudo' || name === 'doas') {
      w = w.slice(1);
      while (w.length && w[0].value.startsWith('-')) {
        const takesArg = /^-[ugCDhpRrT]$/.test(w[0].value);
        w = w.slice(takesArg ? 2 : 1);
      }
      continue;
    }
    if (name === 'env') {
      w = w.slice(1);
      while (w.length && (w[0].value.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].value))) {
        w = w.slice(/^-[uSC]$/.test(w[0].value) ? 2 : 1);
      }
      continue;
    }
    if (['command', 'builtin', 'exec', 'nohup', 'time', 'stdbuf', 'nice', 'ionice', 'setsid', 'chronic'].includes(name)) {
      w = w.slice(1);
      while (w.length && w[0].value.startsWith('-')) w = w.slice(/^-[nkoeiu]$/.test(w[0].value) ? 2 : 1);
      continue;
    }
    if (name === 'timeout') {
      w = w.slice(1);
      while (w.length && w[0].value.startsWith('-')) w = w.slice(/^-[sk]$/.test(w[0].value) ? 2 : 1);
      w = w.slice(1); // the duration
      continue;
    }
    if (name === 'xargs') {
      w = w.slice(1);
      while (w.length && w[0].value.startsWith('-')) w = w.slice(/^-[IEdLnPs]$/.test(w[0].value) ? 2 : 1);
      continue;
    }
    break;
  }
  return w;
}

/** Splits short-flag clusters: `-uf` → ['-u', '-f']. Long flags and values stay as they are. */
const shortFlags = (v) => (/^-[A-Za-z]{2,}$/.test(v) ? [...v.slice(1)].map((c) => `-${c}`) : [v]);

/** git: skips global options; returns [subcommand, args]. */
function gitSub(args) {
  let k = 0;
  while (k < args.length && args[k].value.startsWith('-')) {
    const v = args[k].value;
    k += ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'].includes(v) ? 2 : 1;
  }
  return [args[k]?.value, args.slice(k + 1)];
}

const stripRef = (ref) => ref.replace(/^refs\/heads\//, '');

function denyGitPush(args) {
  const positional = [];
  for (const a of args) {
    const v = a.value;
    if (v === '--') continue;
    if (v.startsWith('--')) {
      if (/^--force(-with-lease|-if-includes)?(=|$)/.test(v)) return REASONS.force;
      if (v === '--mirror') return REASONS.force;
      if (v === '--all' || v === '--branches') return REASONS.pushMain;
      continue;
    }
    if (v.startsWith('-') && v.length > 1) {
      if (shortFlags(v).includes('-f')) return REASONS.force;
      continue;
    }
    positional.push(v);
  }
  for (const ref of positional.slice(1)) {
    if (ref.startsWith('+')) return REASONS.force;
    const dst = stripRef(ref.includes(':') ? ref.slice(ref.indexOf(':') + 1) : ref);
    if (PROTECTED_BRANCHES.has(dst)) return REASONS.pushMain;
  }
  // `git push main` (remote omitted is not possible, but a remote named main is a mistake worth stopping too).
  if (positional.length === 1 && PROTECTED_BRANCHES.has(stripRef(positional[0]))) return REASONS.pushMain;
  return null;
}

function denyGit(args) {
  const [sub, rest] = gitSub(args);
  if (sub === 'push') return denyGitPush(rest);
  if (sub === 'reset') {
    const values = rest.map((a) => a.value);
    if (values.includes('--hard') && values.some((v) => /^(refs\/remotes\/)?[\w.-]+\/(main|master)$/.test(v))) return REASONS.resetMain;
  }
  return null;
}

/** HTTP method of a gh api call: explicit -X/--method, else POST when fields are sent, else GET. */
function ghApiMethod(args) {
  let method = null;
  let fields = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k].value;
    const m = /^(?:-X|--method)(?:=(.*)|(.+))?$/.exec(v);
    if (m && (v.startsWith('-X') || v.startsWith('--method'))) {
      method = m[1] ?? (v.startsWith('-X') && v.length > 2 ? v.slice(2) : args[k + 1]?.value) ?? '';
      if (m[1] === undefined && !(v.startsWith('-X') && v.length > 2)) k++;
      continue;
    }
    if (/^(-f|-F|--field|--raw-field|--input)(=|$)/.test(v)) fields = true;
  }
  return (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
}

function denyGh(args) {
  const v = args
    .map((a) => a.value)
    .filter((x, k, all) => !(x === '-R' || x === '--repo' || all[k - 1] === '-R' || all[k - 1] === '--repo'));
  const [group, action] = v;
  if (group === 'pr' && action === 'merge') return REASONS.merge;
  if (group === 'release') return REASONS.release;
  if (group === 'workflow' && action === 'run') return REASONS.workflow;
  if (group === 'repo' && action === 'delete') return REASONS.repoDelete;
  if (group === 'api') {
    const method = ghApiMethod(args.slice(1));
    if (method === 'DELETE') return REASONS.apiDelete;
    const all = v.slice(1).join(' ');
    if (/mergePullRequest|enablePullRequestAutoMerge|createRelease|updateRelease|deleteRelease/.test(all)) return REASONS.apiWrite;
    if (method !== 'GET') {
      const path = v.slice(1).find((x) => !x.startsWith('-') && x.includes('/')) ?? '';
      if (/\/pulls\/[^/]+\/merge$|auto_merge|\/merges$|\/releases|\/dispatches$/.test(path)) return REASONS.apiWrite;
    }
  }
  return null;
}

/** Is this path (as typed) a secret file? */
function isSecretPath(p, word) {
  // nosemgrep: regex_dos -- constant /\s/, linear
  if (!p || /\s/.test(p)) return false;
  const raw = p.replace(/^(?:--?[\w-]+=)/, ''); // --file=.env
  const base = raw.split('/').pop();
  if (/^\.env/.test(base)) return true;
  if (/\.(key|pem)$/i.test(base)) return true;
  if (
    /(^|\/)\.hermes(\/|$)/.test(raw) &&
    (raw.startsWith('/root/') ||
      raw.startsWith('~/') ||
      word?.tilde ||
      raw.includes('$HOME') ||
      raw.startsWith('.hermes') ||
      raw.includes('/root/.hermes'))
  )
    return true;
  return false;
}

/** Recursive rm whose target is outside `cwd`, the tree itself, or unknown. */
function denyRm(args, cwd) {
  let recursive = false;
  const targets = [];
  let endOfFlags = false;
  for (const a of args) {
    const v = a.value;
    if (!endOfFlags && v === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && v.startsWith('--')) {
      if (v === '--recursive') recursive = true;
      continue;
    }
    if (!endOfFlags && v.startsWith('-') && v.length > 1) {
      if (/[rR]/.test(v.slice(1))) recursive = true;
      continue;
    }
    targets.push(a);
  }
  if (!recursive) return null;
  for (const t of targets) {
    if (t.dynamic || t.tilde || t.value.startsWith('~')) return REASONS.rm;
    if (!cwd) {
      if (isAbsolute(t.value) || t.value.split('/').includes('..')) return REASONS.rm;
      continue;
    }
    const resolved = posix.resolve(cwd, t.value);
    const root = posix.resolve(cwd);
    if (resolved === root || !resolved.startsWith(`${root}/`)) return REASONS.rm;
    if (t.glob && posix.dirname(resolved) === posix.dirname(root)) return REASONS.rm;
  }
  return null;
}

/** Deny check for one simple command; recurses into `sh -c` and `eval`. */
function denySimple(cmd, ctx, depth) {
  for (const w of [...cmd.words, ...cmd.redirects.map((r) => r.target)]) {
    if (isSecretPath(w.value, w)) return REASONS.secret;
  }
  const words = unwrap(cmd.words);
  if (!words.length) return null;
  const name = basename(words[0].value);
  const args = words.slice(1);
  if (name === 'git') return denyGit(args);
  if (name === 'gh') return denyGh(args);
  if (name === 'rm') return denyRm(args, ctx.cwd);
  if (name === 'eval') return denyText(args.map((a) => a.value).join(' '), ctx, depth + 1);
  // Commands run through a package manager: pnpm [--filter X] exec <cmd>, pnpm dlx <cmd>, npx <cmd>.
  const execAt = ['pnpm', 'npm', 'yarn'].includes(name)
    ? args.findIndex((a) => a.value === 'exec' || a.value === 'dlx')
    : name === 'npx'
      ? -1
      : null;
  if (execAt !== null && (execAt >= 0 || name === 'npx')) {
    const inner = args.slice(execAt + 1);
    while (inner.length && inner[0].value.startsWith('-')) inner.shift();
    if (inner.length) return denySimple({ words: inner, redirects: [] }, ctx, depth + 1);
  }
  if (SHELLS.has(name)) {
    const k = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.value));
    if (k >= 0 && args[k + 1]) return denyText(args[k + 1].value, ctx, depth + 1);
  }
  return null;
}

/** Deny check over a whole command string. Returns a reason or null. Throws ParseError on input it can't read. */
function denyText(text, ctx, depth = 0) {
  if (depth > 8) throw new ParseError('nested too deep');
  const { items, subs } = lex(text);
  for (const s of subs) {
    const r = denyText(s, ctx, depth + 1);
    if (r) return r;
  }
  const { commands } = splitCommands(items);
  for (let k = 0; k < commands.length; k++) {
    const r = denySimple(commands[k], ctx, depth);
    if (r) return r;
  }
  // A download piped into a shell: curl ... | sh, or a shell fed by <(curl ...) / "$(curl ...)".
  let pipelineHasFetch = false;
  for (const cmd of commands) {
    const words = unwrap(cmd.words);
    const name = words.length ? basename(words[0].value) : '';
    const isShell = SHELLS.has(name) || name === 'source' || name === '.' || name === 'eval';
    if (isShell && pipelineHasFetch && cmd.sepBefore === '|') return REASONS.pipeShell;
    if (isShell && subsFetch(cmd)) return REASONS.pipeShell;
    if (FETCHERS.has(name)) pipelineHasFetch = true;
    if (cmd.sepAfter !== '|' && cmd.sepAfter !== '|&') pipelineHasFetch = false;
  }
  return null;
}

/** Does any substitution in this command's words (or redirect targets) run curl or wget? */
function subsFetch(cmd) {
  const words = [...cmd.words, ...cmd.redirects.map((r) => r.target)];
  return words.some((w) => (w.subs ?? []).some((body) => /(^|[^\w-])(curl|wget)([^\w-]|$)/.test(body)));
}

// ---------------------------------------------------------------------------------------------------------------
// Allow rules: the same commands as the allow list in .claude/settings.json.
// ---------------------------------------------------------------------------------------------------------------

const PACKAGES = new Set(['agent', 'control', 'dashboard', 'host', 'shared', 'e2e'].map((p) => `@roverqa/${p}`));
const PNPM_SCRIPTS = new Set([
  'build',
  'typecheck',
  'lint',
  'lint:fix',
  'test',
  'knip',
  'gen',
  'hooks:test',
  'docs:vale',
  'docs:markdownlint',
  'docs:lint',
  'docs:gen',
  'docs:gen:check',
  'docs:test',
  'docs:review-dates',
  'gate:test',
  'gate:deps',
  'gate:dup',
  'gate:size',
  'gate:escapes',
  'gate:licences',
]);
const FEATURE_BRANCH = /^claude\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const GH_ALLOWED = { pr: ['view', 'diff', 'checks', 'create', 'edit', 'comment', 'list'], run: ['list', 'view'], issue: ['view', 'list'] };

function allowPnpm(a) {
  if (a[0] === 'install') {
    return a[1] === '--frozen-lockfile' && a.slice(2).every((x) => ['--ignore-scripts', '--offline', '--prefer-offline'].includes(x));
  }
  if (PNPM_SCRIPTS.has(a[0])) return true;
  if (a[0] === '-r') {
    const rest = a.slice(1).filter((x) => !/^--workspace-concurrency=\d+$/.test(x));
    return rest.length === 1 && ['test', 'build', 'typecheck'].includes(rest[0]);
  }
  if (a[0] === 'exec') return a[1] === 'vitest' && a[2] === 'run';
  if (a[0] === '--filter' && PACKAGES.has(a[1])) {
    const r = a.slice(2);
    if (['test', 'build', 'typecheck', 'test:e2e'].includes(r[0])) return r[0] === 'test' || r[0] === 'test:e2e' || r.length === 1;
    if (r[0] === 'exec' && r[1] === 'vitest' && r[2] === 'run') return true;
    if (r[0] === 'exec' && r[1] === 'playwright' && r[2] === 'test') return true;
    if (r[0] === 'exec' && r[1] === 'playwright' && r[2] === 'install') {
      const rest = r.slice(3);
      return rest[rest.length - 1] === 'chromium' && rest.slice(0, -1).every((x) => x === '--with-deps');
    }
  }
  return false;
}

function allowGit(a) {
  const [sub, ...r] = a;
  switch (sub) {
    case 'status':
    case 'diff':
    case 'log':
    case 'show':
    case 'blame':
    case 'rev-parse':
    case 'ls-files':
    case 'merge-base':
    case 'fetch':
    case 'commit':
      return true;
    case 'add':
      return !r.some((x) => x === '--force' || (x.startsWith('-') && !x.startsWith('--') && shortFlags(x).includes('-f')));
    case 'branch':
      return r.every((x) => ['--show-current', '-a', '-r', '-v', '-vv', '--list'].includes(x));
    case 'remote':
      return r.length === 1 && r[0] === '-v';
    case 'stash':
      return r.length === 1 && r[0] === 'list';
    case 'switch':
      if (r[0] === '-c') return r.length === 2 && FEATURE_BRANCH.test(r[1]);
      return r.length === 1 && (FEATURE_BRANCH.test(r[0]) || r[0] === 'main');
    case 'checkout':
      return r.length === 2 && r[0] === '-b' && FEATURE_BRANCH.test(r[1]);
    case 'rebase':
      return r.length === 1 && ['origin/main', '--continue', '--abort', '--skip'].includes(r[0]);
    case 'merge':
      return (
        (r.length === 1 && ['origin/main', '--abort'].includes(r[0])) ||
        (r.length === 2 && r[0] === '--no-edit' && ['origin/main', 'FETCH_HEAD'].includes(r[1]))
      );
    case 'push': {
      const rest = r[0] === '-u' || r[0] === '--set-upstream' ? r.slice(1) : r;
      return rest.length === 2 && rest[0] === 'origin' && FEATURE_BRANCH.test(rest[1]) && !rest[1].includes('..');
    }
    default:
      return false;
  }
}

function allowDockerCompose(a) {
  let k = 0;
  while (k < a.length && ['-p', '--project-name', '-f', '--file'].includes(a[k])) k += 2;
  const [sub, ...r] = a.slice(k);
  if (sub === 'ps' || sub === 'logs') return true;
  if (sub === 'config') return r.length >= 1 && r.every((x) => ['--quiet', '-q', '--services', '--volumes', '--images'].includes(x));
  return false;
}

/** Is this simple command on the allow list? Words must be literal (no expansions). */
function allowSimple(values) {
  const [name, ...a] = values;
  if (name === 'pnpm') return allowPnpm(a);
  if (name === 'git') return allowGit(a);
  if (name === 'gh') return Boolean(GH_ALLOWED[a[0]]?.includes(a[1]));
  if (name === 'docker' && a[0] === 'compose') return allowDockerCompose(a.slice(1));
  if (name === 'node') {
    if (a.length === 1 && a[0] === 'scripts/ci/check-runs-on.mjs') return true;
    if (a[0] === 'stryker/run.mjs') return true;
  }
  return false;
}

/** Read-only filters allowed on the receiving end of a pipe from an allowed command (no file arguments). */
function allowFilter(values) {
  const [name, ...a] = values;
  const flagsOnly = (xs) => xs.every((x) => /^-[A-Za-z]*\d*$|^--[a-z-]+(=\d+)?$|^\d+$/.test(x));
  if (name === 'head' || name === 'tail')
    // nosemgrep: regex_dos -- constant, anchored, disjoint quantifiers: linear
    return flagsOnly(a.filter((x, k) => !(/^-[nc]$/.test(a[k - 1] ?? '') && /^\d+$/.test(x)))) && !a.includes('-f');
  if (name === 'wc') return flagsOnly(a);
  if (name === 'sort') return flagsOnly(a) && !a.some((x) => x.startsWith('-o') || x.startsWith('--output'));
  if (name === 'uniq') return flagsOnly(a);
  if (name === 'grep') {
    const positional = a.filter((x) => !x.startsWith('-'));
    return positional.length <= 1 && !a.some((x) => /^-[A-Za-z]*[fr]|^--(file|recursive)/.test(x));
  }
  return false;
}

/** Redirects that change nothing on disk: 2>&1, >&2, >/dev/null, 2>/dev/null, &>/dev/null. */
function safeRedirect({ fd, op, target }) {
  if (target.dynamic) return false;
  if (op === '>&') return ['', '1', '2'].includes(fd) && ['1', '2'].includes(target.value);
  return ['>', '>>', '&>', '&>>'].includes(op) && ['', '1', '2'].includes(fd) && target.value === '/dev/null';
}

function allowText(text) {
  const { items, subs, flags } = lex(text);
  if (subs.length || flags.heredoc || flags.processSub) return false;
  const { commands, grouped } = splitCommands(items);
  if (grouped || commands.length === 0) return false;
  for (const cmd of commands) {
    if (cmd.sepAfter && !['&&', '||', ';', '|', '\n'].includes(cmd.sepAfter)) return false;
    if (!cmd.redirects.every(safeRedirect)) return false;
    if (cmd.words.length === 0 || cmd.words.some((w) => w.dynamic || w.tilde)) return false;
    const values = cmd.words.map((w) => w.value);
    if (allowSimple(values)) continue;
    if (cmd.sepBefore === '|' && allowFilter(values)) continue;
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// The decision.
// ---------------------------------------------------------------------------------------------------------------

const FILE_TOOLS = { Read: ['file_path'], Grep: ['path', 'glob'], Glob: ['path', 'pattern'], NotebookRead: ['notebook_path'] };

/**
 * Decides one PermissionRequest. Returns { behavior: 'allow' }, { behavior: 'deny', message } or null (no decision).
 * Never throws: anything unexpected is null.
 */
export function decide(input) {
  try {
    if (!input || typeof input !== 'object') return null;
    const tool = input.tool_name;
    const ti = input.tool_input;
    if (!ti || typeof ti !== 'object') return null;
    const cwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : null;

    if (FILE_TOOLS[tool]) {
      for (const key of FILE_TOOLS[tool]) {
        const v = ti[key];
        if (typeof v === 'string' && (isSecretPath(v) || /(^|\/)\.hermes(\/|$)/.test(v)))
          return { behavior: 'deny', message: REASONS.secret };
      }
      return null;
    }
    if (tool !== 'Bash') return null;
    const command = ti.command;
    if (typeof command !== 'string' || command.trim() === '') return null;

    let reason;
    try {
      reason = denyText(command, { cwd });
    } catch (e) {
      if (e instanceof ParseError) return null;
      throw e;
    }
    if (reason) return { behavior: 'deny', message: reason };
    return allowText(command) ? { behavior: 'allow' } : null;
  } catch {
    return null;
  }
}

/** Builds the hook's stdout for a decision, or '' for none. */
export function render(decision) {
  if (!decision) return '';
  const d = decision.behavior === 'deny' ? { behavior: 'deny', message: decision.message } : { behavior: 'allow' };
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });
}

async function main() {
  let out = '';
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    out = render(decide(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
  } catch {
    out = '';
  }
  if (out) process.stdout.write(out);
  process.exitCode = 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    process.exitCode = 0;
  });
}
