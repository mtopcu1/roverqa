// Where the Claude CLI is, without running it: the agent image does not include it (docs/quickstart.md), so a job
// checks before it opens a browser or resets the app.
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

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
