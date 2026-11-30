#!/usr/bin/env node
// Notification hook (matcher `permission_prompt`, wired in .claude/settings.json): tells the maintainers that a
// Claude Code session on this repo is waiting at a permission prompt, so nobody has to watch the session.
//
// Does nothing unless ROVER_BOSS_WEBHOOK_URL is set: contributors who clone the repo send nothing anywhere.
// With it set, POSTs {event: "permission_wait", session, repo, branch, message} as JSON, with
// `Authorization: Bearer $ROVER_BOSS_WEBHOOK_TOKEN` when that is set. The message is scrubbed of anything that looks
// like a token or key, then cut to 500 characters. Plain http only to localhost. Never prints, always exits 0,
// gives up after 5 s. Node 22, stdlib only.
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_MESSAGE = 500;
const TIMEOUT_MS = 5000;
const REDACTED = '[redacted]';

const SECRET_PATTERNS = [
  // PEM private keys, whole block.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // Credentials in URLs: scheme://user:password@host.
  /(?<=:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g,
  // Authorization headers.
  /(?<=\b(?:Bearer|Basic|token)\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  // NAME=value / name: value where the name says it is secret.
  /(?<=\b[\w-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[\w-]*["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
  // Well-known token shapes.
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  // Anything long, unbroken and mixing letters and digits (paths have slashes and are left alone).
  /(?<![\w/.-])(?=[A-Za-z0-9_+=-]*\d)(?=[A-Za-z0-9_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{32,}/g,
];

/** Replaces anything that looks like a token, key or password with [redacted]. */
export function scrub(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
  return out;
}

/** The webhook URL, or null when it is unset, malformed, or plain http to anything but this machine. */
export function webhookUrl(env) {
  const raw = env.ROVER_BOSS_WEBHOOK_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return url;
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url;
  } catch {
    // Malformed: send nothing.
  }
  return null;
}

function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** owner/name from the origin remote (https or ssh form), else the directory name. */
function repoName(cwd) {
  const origin = git(cwd, ['remote', 'get-url', 'origin']);
  const m = /[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(origin);
  return m ? m[1] : basename(cwd);
}

/** Builds the event to send for one Notification hook input. */
export function buildEvent(input) {
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  return {
    event: 'permission_wait',
    session: String(input.session_id ?? ''),
    repo: repoName(cwd),
    branch: git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    message: scrub(input.message).slice(0, MAX_MESSAGE),
  };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(env) {
  const url = webhookUrl(env);
  if (!url) return;
  const input = JSON.parse(await readStdin());
  if (!input || typeof input !== 'object') return;
  if (input.notification_type && input.notification_type !== 'permission_prompt') return;
  const headers = { 'content-type': 'application/json' };
  if (env.ROVER_BOSS_WEBHOOK_TOKEN) headers.authorization = `Bearer ${env.ROVER_BOSS_WEBHOOK_TOKEN}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildEvent(input)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
  });
  await res.body?.cancel();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Hard stop: whatever happens, the session never waits on this hook for more than ~5 s.
  setTimeout(() => process.exit(0), TIMEOUT_MS + 500).unref();
  main(process.env)
    .catch(() => {})
    .finally(() => {
      process.exitCode = 0;
    });
}
