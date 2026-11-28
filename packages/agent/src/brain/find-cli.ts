// The Claude CLI that runs the brain. The agent image does not include it: the user adds it in their own image
// (docs/quickstart.md). A job checks for it before it opens a browser or resets the app.
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/** The doc section that shows how to add the Claude CLI to the agent image. */
export const CLAUDE_CLI_DOC = 'docs/quickstart.md#add-the-claude-cli-to-the-agent-image';

/**
 * The job detail when the agent has no Claude CLI. Control matches its start ("Claude CLI not found") to fail the
 * Agents row on Settings → Health (control/src/health/service.ts CLAUDE_CLI_MISSING): keep the two in step.
 */
export function claudeCliMissingDetail(bin: string): string {
  return (
    `Claude CLI not found on this agent (looked for \`${bin}\`). The Rover agent image does not include it: ` +
    `add it to your agent image (${CLAUDE_CLI_DOC}) or set ROVERQA_CLAUDE_BIN to its path, then start the run again.`
  );
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The path `spawn(bin)` would run, or null when there is none: `bin` itself if it has a slash, else the first match on PATH. */
export function findClaudeCli(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!bin) return null;
  if (bin.includes('/') || bin.includes('\\')) return executable(bin) ? bin : null;
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  // Windows-native agents: spawn finds claude.cmd / claude.exe through PATHEXT.
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of dirs)
    for (const ext of exts) {
      const file = path.join(dir, bin + ext);
      if (executable(file)) return file;
    }
  return null;
}
