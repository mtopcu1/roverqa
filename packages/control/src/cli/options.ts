// Shared CLI option parsing: config file + env overrides, and the one error handler every control CLI uses.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type ControlConfig, EngineSettings, errorMessage } from '@roverqa/shared';
import type { ControlOptions } from '../context.js';
import { HashEmbedder } from '../embedder/index.js';
import { StartupError, UsageError } from '../util/errors.js';
import { startupFailure } from '../util/periodic.js';

export const COMMON_OPTIONS = {
  config: { type: 'string', short: 'c' },
  'data-dir': { type: 'string' },
  embedder: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

export function parse<O extends Record<string, { type: 'string' | 'boolean'; short?: string }>>(
  options: O,
  args: string[] = process.argv.slice(2),
) {
  try {
    return parseArgs({ args, options: { ...COMMON_OPTIONS, ...options }, allowPositionals: true, strict: true });
  } catch (e) {
    // Node's own text names the flag; drop its hint about positionals starting with '-'.
    if (e instanceof Error && 'code' in e && String(e.code).startsWith('ERR_PARSE_ARGS'))
      throw new UsageError(e.message.split('. To specify')[0]);
    throw e;
  }
}

/** A port from a flag or a variable: a whole number from 1 to 65535. */
function port(raw: string, source: string, Err: typeof StartupError): number {
  const n = Number(raw);
  // nosemgrep: regex_dos -- constant /^\d+$/, linear
  if (!/^\d+$/.test(raw.trim()) || n < 1 || n > 65535) throw new Err(`${source} must be a port number from 1 to 65535, got "${raw}"`);
  return n;
}

/**
 * Control options from (lowest to highest priority): defaults, the JSON config file (`--config`, or ROVERQA_CONFIG),
 * environment variables (ROVERQA_DATA_DIR, ROVERQA_PORT, ROVERQA_HOST, ROVERQA_PUBLIC_URL, ROVERQA_DASHBOARD_DIR,
 * ROVERQA_EMBEDDER, ROVERQA_MAP_STARTUP_MAINTENANCE, ROVERQA_ENGINE_URL, ROVERQA_ENGINE_TOKEN_REF),
 * then flags.
 */
export function controlOptions(values: Record<string, string | boolean | undefined>): ControlOptions {
  const file = (values.config as string | undefined) ?? process.env.ROVERQA_CONFIG;
  let config: Partial<ControlConfig> = {};
  if (file) {
    if (!existsSync(file)) throw new StartupError(`config file not found: ${file}`);
    try {
      config = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new StartupError(`config file ${file} is not valid JSON: ${errorMessage(e)}`);
    }
  }
  const env = process.env;
  const listen = { host: config.listen?.host ?? '0.0.0.0', port: config.listen?.port ?? 8640 };
  if (env.ROVERQA_HOST) listen.host = env.ROVERQA_HOST;
  if (env.ROVERQA_PORT) listen.port = port(env.ROVERQA_PORT, 'ROVERQA_PORT', StartupError);
  // Before the public URL: hosts and agents get a URL on the port control listens on.
  if (typeof values.port === 'string') listen.port = port(values.port, '--port', UsageError);
  config = {
    ...config,
    listen,
    public_url: env.ROVERQA_PUBLIC_URL ?? config.public_url ?? `http://localhost:${listen.port}`,
    data_dir: (values['data-dir'] as string | undefined) ?? env.ROVERQA_DATA_DIR ?? config.data_dir ?? './data',
  };
  const engine = engineFromEnv(env);
  if (engine) config.engine = engine;
  const opts: ControlOptions = { config, dashboardDir: env.ROVERQA_DASHBOARD_DIR ?? null };
  const embedder = (values.embedder as string | undefined) ?? env.ROVERQA_EMBEDDER;
  if (embedder === 'hash') opts.embedder = new HashEmbedder();
  else if (embedder && embedder !== 'e5') throw new StartupError(`unknown embedder "${embedder}" (use e5 or hash)`);
  const maintenance = env.ROVERQA_MAP_STARTUP_MAINTENANCE?.trim().toLowerCase();
  if (maintenance === 'off') opts.mapMaintenanceOnStart = false;
  else if (maintenance && maintenance !== 'on')
    throw new StartupError(`ROVERQA_MAP_STARTUP_MAINTENANCE must be on or off, got "${env.ROVERQA_MAP_STARTUP_MAINTENANCE}"`);
  return opts;
}

/**
 * The engine from control's environment: ROVERQA_ENGINE_URL enables it (its token from ROVERQA_ENGINE_TOKEN_REF, default
 * `env:ROVERQA_ENGINE_TOKEN`). Unset or empty: null, and the config file's `engine` stands.
 */
export function engineFromEnv(env: NodeJS.ProcessEnv): EngineSettings | null {
  const url = env.ROVERQA_ENGINE_URL?.trim();
  if (!url) return null;
  const r = EngineSettings.safeParse({ enabled: true, url, token_ref: env.ROVERQA_ENGINE_TOKEN_REF?.trim() || 'env:ROVERQA_ENGINE_TOKEN' });
  if (!r.success) {
    const what = r.error.issues.some((i) => i.path[0] === 'token_ref')
      ? `ROVERQA_ENGINE_TOKEN_REF must be env:NAME or secret:NAME`
      : `ROVERQA_ENGINE_URL is not a URL: "${url}"`;
    throw new StartupError(`${what}. Unset ROVERQA_ENGINE_URL to run without an engine.`);
  }
  return r.data;
}

/**
 * A control CLI's error handler. A setup mistake prints one `roverqa control:` line with the fix and exits 1 (2, with
 * the usage, for a wrong flag). Anything else is a bug: it returns, and the caller rethrows it with its stack.
 */
export function exitOnSetupError(e: unknown, usage: string, opts?: ControlOptions): void {
  const line = startupFailure(e, opts?.dbPath ?? join(opts?.config?.data_dir ?? '.', 'control.db'));
  if (!line) return;
  console.error(line);
  if (e instanceof UsageError) console.error(usage);
  process.exit(e instanceof UsageError ? 2 : 1);
}
