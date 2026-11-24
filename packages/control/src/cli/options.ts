// Shared CLI option parsing: config file + env overrides.
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { ControlConfig } from '@roverqa/shared';
import type { ControlOptions } from '../context.js';
import { HashEmbedder } from '../embedder/index.js';

export const COMMON_OPTIONS = {
  config: { type: 'string', short: 'c' },
  'data-dir': { type: 'string' },
  embedder: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

export function parse<O extends Record<string, { type: 'string' | 'boolean'; short?: string }>>(options: O) {
  return parseArgs({ options: { ...COMMON_OPTIONS, ...options }, allowPositionals: true, strict: true });
}

/**
 * Control options from (lowest to highest priority): defaults, the JSON config file (`--config`, or ROVERQA_CONFIG),
 * environment variables (ROVERQA_DATA_DIR, ROVERQA_PORT, ROVERQA_HOST, ROVERQA_PUBLIC_URL, ROVERQA_DASHBOARD_DIR),
 * then flags.
 */
export function controlOptions(values: Record<string, string | boolean | undefined>): ControlOptions {
  const file = (values.config as string | undefined) ?? process.env.ROVERQA_CONFIG;
  let config: Partial<ControlConfig> = {};
  if (file) {
    if (!existsSync(file)) throw new Error(`config file not found: ${file}`);
    config = JSON.parse(readFileSync(file, 'utf8'));
  }
  const env = process.env;
  const listen = { host: config.listen?.host ?? '0.0.0.0', port: config.listen?.port ?? 8640 };
  if (env.ROVERQA_HOST) listen.host = env.ROVERQA_HOST;
  if (env.ROVERQA_PORT) listen.port = Number(env.ROVERQA_PORT);
  config = {
    ...config,
    listen,
    public_url: env.ROVERQA_PUBLIC_URL ?? config.public_url ?? `http://localhost:${listen.port}`,
    data_dir: (values['data-dir'] as string | undefined) ?? env.ROVERQA_DATA_DIR ?? config.data_dir ?? './data',
  };
  const opts: ControlOptions = { config, dashboardDir: env.ROVERQA_DASHBOARD_DIR ?? null };
  const embedder = (values.embedder as string | undefined) ?? env.ROVERQA_EMBEDDER;
  if (embedder === 'hash') opts.embedder = new HashEmbedder();
  else if (embedder && embedder !== 'e5') throw new Error(`unknown embedder "${embedder}" (use e5 or hash)`);
  return opts;
}
