// The default Claude token validator for the brain health check: one `claude -p` turn in a minimal environment.
import { execFile } from 'node:child_process';
import type { ClaudeTokenValidator } from './checks.js';

/** Default validator: one `claude -p` turn on the cheapest model, token only in the child's env. */
export function cliTokenValidator(claudeBin: string, env: NodeJS.ProcessEnv = process.env): ClaudeTokenValidator {
  return (token) =>
    new Promise((resolve) => {
      execFile(
        claudeBin,
        // No tools and only the project's settings: the CLI must not load hooks or plugins from control's home.
        [
          '-p',
          'Reply with OK.',
          '--model',
          'haiku',
          '--max-turns',
          '1',
          '--output-format',
          'json',
          '--tools',
          '',
          '--setting-sources',
          'project',
        ],
        { timeout: 90_000, env: tokenCheckEnv(env, token), maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve({ ok: null, detail: `not validated (no claude CLI on control; agents validate it at job start)` });
            return;
          }
          try {
            const j = JSON.parse(stdout) as { is_error?: boolean; result?: string };
            if (j.is_error) resolve({ ok: false, detail: String(j.result ?? 'error').slice(0, 200) });
            else resolve({ ok: true, detail: 'ok' });
          } catch {
            resolve({ ok: false, detail: (err?.message ?? 'no JSON output').split('\n')[0]!.slice(0, 200) });
          }
        },
      );
    });
}

/**
 * The token check's whole environment: never control's own (its encryption key and admin password live there).
 * Claude Code's memory is off, as for the brain (agent `claudeEnv`).
 */
function tokenCheckEnv(env: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    DISABLE_AUTOUPDATER: '1',
  };
}
