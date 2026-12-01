// `roverqa-agent doctor`: checks the machine can run a job and prints a table with a fix for each failed row.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { errorMessage, MIN_VISION_CONTEXT_TOKENS, RECOMMENDED_VISION_CONTEXT_TOKENS, type VisionEndpoint } from '@roverqa/shared';
import { CLAUDE_CLI_DOC } from './brain/find-cli.js';
import { solidPng } from './image/png.js';
import { JobSecrets } from './util/secrets.js';
import { VisionClient } from './vision/client.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';
export interface CheckRow {
  check: string;
  status: CheckStatus;
  detail: string;
  fix: string | null;
}

export interface DoctorInput {
  vision: VisionEndpoint | null;
  claudeBin: string;
  controlUrl: string | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  run?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  chromiumPath?: () => string | null;
  /**
   * Run by a host supervisor before any job (ROVERQA_DOCTOR_PER_JOB=1): the vision endpoint and the Claude token come
   * from control with each job, so their absence here is skipped, not a failure.
   */
  perJob?: boolean;
  /** Why ROVERQA_VISION_* can't be used though it is set (`vision` is then null). */
  visionError?: string | null;
  /** Why the control URL can't be used though it is set (`controlUrl` is then null). */
  controlUrlError?: string | null;
  /** Running from a source checkout, where `pnpm` can install Chromium. Default: the workspace file is there. */
  inCheckout?: boolean;
}

/** The repo's workspace file, two levels above this package's src/ or dist/; not in the agent image. */
const inSourceCheckout = () => existsSync(new URL('../../../pnpm-workspace.yaml', import.meta.url));

function defaultRun(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code as number) : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err?.message ?? '')) });
    });
  });
}

async function defaultChromium(): Promise<string | null> {
  try {
    const { chromium } = await import('playwright');
    const p = chromium.executablePath();
    return p && existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** Context length the server reports: vLLM `max_model_len` on /v1/models, or Ollama's /api/show. */
async function serverContext(
  v: VisionEndpoint,
  f: typeof fetch,
  models: { id?: string; max_model_len?: number }[],
): Promise<number | null> {
  const m = models.find((x) => x.id === v.model);
  if (typeof m?.max_model_len === 'number') return m.max_model_len;
  try {
    const root = v.base_url.replace(/\/v1\/?$/, '');
    const r = await f(`${root}/api/show`, {
      method: 'POST',
      body: JSON.stringify({ model: v.model }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { parameters?: string; model_info?: Record<string, unknown> };
    const numCtx = j.parameters?.match(/num_ctx\s+(\d+)/)?.[1];
    if (numCtx) return Number(numCtx);
    // model_info has the model's maximum; the loaded context may be smaller (Ollama default 4k).
    return null;
  } catch {
    return null;
  }
}

/** The checks of a configured vision endpoint: reachable, model served, context length, instruct (no thinking). */
async function endpointRows(v: VisionEndpoint, f: typeof fetch, env: NodeJS.ProcessEnv): Promise<CheckRow[]> {
  const rows: CheckRow[] = [];
  let models: { id?: string; max_model_len?: number }[] | null = null;
  try {
    const r = await f(`${v.base_url.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    models = ((await r.json()) as { data?: { id?: string; max_model_len?: number }[] }).data ?? [];
    rows.push({ check: 'Vision endpoint reachable', status: 'ok', detail: `${models.length} model(s) served`, fix: null });
  } catch (e) {
    rows.push({
      check: 'Vision endpoint reachable',
      status: 'fail',
      detail: errorMessage(e),
      fix: 'Start the model server and check the URL, port and firewall from this machine (curl <BASE_URL>/models).',
    });
  }
  if (models) {
    const served = models.some((m) => m.id === v.model);
    rows.push({
      check: 'Vision model served',
      status: served ? 'ok' : 'fail',
      detail: served ? v.model : `${v.model} not in ${models.map((m) => m.id).join(', ') || 'the list'}`,
      fix: served ? null : 'Use the model name exactly as /v1/models lists it, or load the model on the server.',
    });
    const ctx = await serverContext(v, f, models);
    rows.push(
      ctx === null
        ? {
            check: `Vision context ≥ ${MIN_VISION_CONTEXT_TOKENS}`,
            status: 'warn',
            detail: 'server does not report its context length',
            fix: `Make sure the server runs with ≥ ${RECOMMENDED_VISION_CONTEXT_TOKENS} tokens (vLLM --max-model-len, Ollama OLLAMA_CONTEXT_LENGTH).`,
          }
        : {
            check: `Vision context ≥ ${MIN_VISION_CONTEXT_TOKENS}`,
            status: ctx >= MIN_VISION_CONTEXT_TOKENS ? 'ok' : ctx >= 24_000 ? 'warn' : 'fail',
            detail: `${ctx} tokens`,
            fix:
              ctx >= MIN_VISION_CONTEXT_TOKENS
                ? null
                : ctx >= 24_000
                  ? `Works, but ${RECOMMENDED_VISION_CONTEXT_TOKENS} is recommended for long re-planning chains.`
                  : `Raise the server context to ≥ ${RECOMMENDED_VISION_CONTEXT_TOKENS} (vLLM --max-model-len, Ollama OLLAMA_CONTEXT_LENGTH).`,
          },
    );
    if (served) {
      try {
        // nosemgrep: regex_dos -- constant literal /<think>/, linear
        const r = await new VisionClient(v, new JobSecrets([], env), f).call(
          solidPng(64, 64, [255, 255, 255]),
          'Reply with the single word OK.',
          {
            maxTokens: 300,
          },
        );
        const thinks = !!r.reasoning || /<think>/i.test(r.text) || r.usage.output > 60;
        rows.push({
          check: 'Vision model is instruct (no thinking)',
          status: thinks ? 'fail' : 'ok',
          detail: thinks
            ? `thinking output detected (${r.usage.output} output tokens)`
            : `answered in ${r.ms} ms, ${r.usage.output} output tokens`,
          fix: thinks
            ? 'Serve an Instruct (non-thinking) VL model, e.g. a Qwen3-VL "Instruct" variant, or disable thinking on the server.'
            : null,
        });
      } catch (e) {
        rows.push({
          check: 'Vision model is instruct (no thinking)',
          status: 'fail',
          detail: errorMessage(e).slice(0, 160),
          fix: 'Check the server log; the model must accept one image per request.',
        });
      }
    }
  }
  return rows;
}

export async function runDoctor(i: DoctorInput): Promise<CheckRow[]> {
  const f = i.fetchImpl ?? fetch;
  const run = i.run ?? defaultRun;
  const rows: CheckRow[] = [];

  // --- vision endpoint
  if (i.visionError) {
    rows.push({
      check: 'Vision endpoint configured',
      status: 'fail',
      detail: i.visionError,
      fix: 'Fix the named variable: ROVERQA_VISION_BASE_URL is the endpoint URL ending in /v1, ROVERQA_VISION_MODEL the model name it serves.',
    });
  } else if (!i.vision && i.perJob) {
    rows.push({ check: 'Vision endpoint configured', status: 'skip', detail: 'control hands it out with each job', fix: null });
  } else if (!i.vision) {
    rows.push({
      check: 'Vision endpoint configured',
      status: 'fail',
      detail: 'ROVERQA_VISION_BASE_URL / ROVERQA_VISION_MODEL not set',
      fix: 'Set ROVERQA_VISION_BASE_URL (ending in /v1) and ROVERQA_VISION_MODEL to the endpoint control hands out.',
    });
  } else {
    rows.push(...(await endpointRows(i.vision, f, i.env ?? process.env)));
  }

  // --- claude CLI
  const ver = await run(i.claudeBin, ['--version']);
  if (ver.code !== 0) {
    rows.push({
      check: 'Claude CLI installed',
      status: 'fail',
      // ENOENT: no such program, the usual case since the agent image does not include the CLI.
      detail: /\bENOENT\b/.test(ver.stderr) ? `${i.claudeBin} not found` : ver.stderr.trim().slice(0, 160) || `${i.claudeBin} not found`,
      fix: `The Rover agent image does not include the Claude CLI: add it to your agent image (${CLAUDE_CLI_DOC}) or set ROVERQA_CLAUDE_BIN to its path.`,
    });
  } else {
    rows.push({ check: 'Claude CLI installed', status: 'ok', detail: ver.stdout.trim(), fix: null });
    const env = i.env ?? process.env;
    if (env.CLAUDE_CODE_OAUTH_TOKEN) {
      rows.push({ check: 'Claude CLI logged in', status: 'ok', detail: 'CLAUDE_CODE_OAUTH_TOKEN is set', fix: null });
    } else if (i.perJob) {
      rows.push({
        check: 'Claude CLI logged in',
        status: 'skip',
        detail: 'control hands the token out with each job (Settings → Secrets)',
        fix: null,
      });
    } else {
      const st = await run(i.claudeBin, ['auth', 'status']);
      let logged = false;
      try {
        logged = (JSON.parse(st.stdout) as { loggedIn?: boolean }).loggedIn === true;
      } catch {
        logged = st.code === 0 && /logged in/i.test(st.stdout);
      }
      rows.push({
        check: 'Claude CLI logged in',
        status: logged ? 'ok' : 'fail',
        detail: logged ? 'logged in' : 'not logged in',
        fix: logged ? null : 'Run `claude setup-token` once and set CLAUDE_CODE_OAUTH_TOKEN (manual step; Rover never logs in for you).',
      });
    }
  }

  // --- browser
  const chromium = i.chromiumPath ? i.chromiumPath() : await defaultChromium();
  rows.push({
    check: 'Chromium present',
    status: chromium ? 'ok' : 'fail',
    detail: chromium ?? 'Playwright Chromium not installed',
    fix: chromium
      ? null
      : !i.perJob && (i.inCheckout ?? inSourceCheckout())
        ? 'Run: pnpm --filter @roverqa/agent exec playwright install --with-deps chromium'
        : "The agent image has no Chromium: build it FROM roverqa/agent, which ships it, and set it as the host's agent image (docs/agent-hosts.md#set-the-agent-image).",
  });

  // --- control
  if (i.controlUrlError) {
    rows.push({
      check: 'Control reachable',
      status: 'fail',
      detail: i.controlUrlError,
      fix: 'Set ROVERQA_CONTROL_URL to the URL from setup, for example http://<CONTROL_HOST>:8640.',
    });
  } else if (!i.controlUrl) {
    rows.push({
      check: 'Control reachable',
      status: 'skip',
      detail: 'ROVERQA_CONTROL_URL not set',
      fix: 'Set ROVERQA_CONTROL_URL to the URL from setup.',
    });
  } else {
    try {
      const r = await f(`${i.controlUrl.replace(/\/$/, '')}/api/v1/health`, { signal: AbortSignal.timeout(10_000) });
      rows.push({
        check: 'Control reachable',
        status: r.ok ? 'ok' : 'fail',
        detail: `HTTP ${r.status}`,
        fix: r.ok ? null : 'Check the control URL and that control is running.',
      });
    } catch (e) {
      rows.push({
        check: 'Control reachable',
        status: 'fail',
        detail: errorMessage(e),
        fix: 'Check the URL, DNS and firewall; agents dial out to control (Tailscale, LAN, reverse proxy or SSH tunnel).',
      });
    }
  }
  return rows;
}

/**
 * The rows as one JSON line, for the host supervisor (`--json`, or ROVERQA_DOCTOR_JSON=1, which older agents ignore).
 * Unlike the table it keeps every detail whole and the skip status.
 */
export function formatDoctorJson(rows: CheckRow[]): string {
  return JSON.stringify({ roverqa_doctor: 1, checks: rows });
}

const ICON: Record<CheckStatus, string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

export function formatDoctorTable(rows: CheckRow[]): string {
  const w1 = Math.max(5, ...rows.map((r) => r.check.length));
  const w2 = Math.min(60, Math.max(6, ...rows.map((r) => r.detail.length)));
  const line = (a: string, b: string, c: string, d: string) => `${a.padEnd(6)} ${b.padEnd(w1)}  ${c.slice(0, 60).padEnd(w2)}  ${d}`;
  const out = [line('', 'Check', 'Detail', 'Fix'), line('', '-'.repeat(w1), '-'.repeat(w2), '---')];
  for (const r of rows) out.push(line(ICON[r.status], r.check, r.detail, r.fix ?? ''));
  return out.join('\n');
}
