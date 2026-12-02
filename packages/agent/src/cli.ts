// roverqa-agent: `run` (take jobs from control), `warm` (wait for a job's launch file, then run it), `mcp` (stdio MCP server for the brain), `doctor` (machine checks).
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { errorMessage, makeLogger } from '@roverqa/shared';
import { AgentRejectedError, runAgent } from './agent.js';
import { CLAUDE_CLI_DOC } from './brain/find-cli.js';
import { AgentConfigError, loadAgentConfig, visionFromEnv } from './config.js';
import { formatDoctorJson, formatDoctorTable, runDoctor } from './doctor.js';
import { applyLaunch, markReady, waitForLaunch } from './host/launch.js';
import { bridgeHandler } from './mcp/bridge.js';
import { createMcpServer } from './mcp/server.js';
import { AGENT_VERSION } from './transport/client.js';

const USAGE = `roverqa-agent ${AGENT_VERSION}

Usage:
  roverqa-agent run [--config <file>] [--once] [--max-minutes <n>]
  roverqa-agent warm [--config <file>] [--max-minutes <n>]
  roverqa-agent mcp
  roverqa-agent doctor [--config <file>] [--json]

Environment: ROVERQA_CONTROL_URL, ROVERQA_AGENT_TOKEN, ROVERQA_APP_URL (or APP_READY), ROVERQA_BUFFER_DIR,
ROVERQA_CLAUDE_BIN, ROVERQA_VISION_BASE_URL / _MODEL / _API_KEY / _FAMILY (doctor), ROVERQA_DOCTOR_PER_JOB=1
(doctor on an agent host: skip what control hands out per job), ROVERQA_DOCTOR_JSON=1 (same as --json),
ROVERQA_HEADFUL=1, ROVERQA_LAUNCH_FILE (warm: where the host writes the job's launch file).`;

// Startup errors as the same JSON lines as the running agent, so a log shipper keeps them. warn and error go to stderr
// (stdout is the MCP protocol in `mcp` mode).
const logger = makeLogger('agent');
const log = (msg: string) => logger(/^(warning|doctor):/.test(msg) ? 'warn' : 'error', msg);

async function main(argv: string[]): Promise<number> {
  let [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const values = parseFlags(rest);
  if (typeof values === 'string') return usageError(values);
  if (!cmd || values.help || cmd === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return cmd ? 0 : 2;
  }
  const maxMinutes = values['max-minutes'];
  if (maxMinutes !== undefined && !/^[1-9]\d*$/.test(maxMinutes.trim()))
    return usageError(`--max-minutes must be a whole number of minutes (1 or more), got "${maxMinutes}"`);

  if (cmd === 'mcp') {
    // stdout belongs to the MCP transport.
    console.log = console.error;
    const url = process.env.ROVERQA_BRIDGE_URL;
    const token = process.env.ROVERQA_BRIDGE_TOKEN;
    if (!url || !token) {
      log('mcp: ROVERQA_BRIDGE_URL / ROVERQA_BRIDGE_TOKEN are not set. `roverqa-agent run` starts this server for the brain.');
      return 2;
    }
    const server = createMcpServer(bridgeHandler(url, token));
    await server.connect(new StdioServerTransport());
    await new Promise<void>((resolve) => process.stdin.on('close', resolve));
    return 0;
  }

  if (cmd === 'warm') {
    const code = await takeLaunch();
    if (code !== null) return code;
    cmd = 'run';
    values.once = true;
  }

  const config = loadConfig(values.config ?? null);
  const { cfg, error } = config;
  if (cmd === 'doctor') return doctor(config, values.json);

  if (cmd === 'run') {
    if (error) {
      log(`run: ${error}`);
      return 1;
    }
    if (!cfg) {
      log('run: set ROVERQA_CONTROL_URL (or pass --config with control_url).');
      return 2;
    }
    if (!cfg.token) {
      log(`run: the agent token is missing (${cfg.agent.agent_token_ref}).`);
      return 2;
    }
    if (!cfg.appUrl) {
      log('run: set ROVERQA_APP_URL (or APP_READY) to the URL of the app under test.');
      return 2;
    }
    let claudeVersion: string | null = null;
    try {
      claudeVersion = execFileSync(cfg.agent.claude_bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim();
    } catch {
      // The agent image does not include the Claude CLI: jobs fail at once until it is added (CLAUDE_CLI_DOC).
      log(
        `warning: ${cfg.agent.claude_bin} --version failed: jobs will fail until the Claude CLI is added (${CLAUDE_CLI_DOC}); run \`roverqa-agent doctor\``,
      );
    }
    const result = await runAgent({
      agent: cfg.agent,
      token: cfg.token,
      appUrl: cfg.appUrl,
      headless: cfg.headless,
      // The brain starts this same program in `mcp` mode (same Node flags, so it also works from source via tsx).
      mcpCommand: { command: process.execPath, args: [...process.execArgv, process.argv[1]!, 'mcp'] },
      once: values.once ?? false,
      maxMinutes: maxMinutes !== undefined ? Number(maxMinutes) : null,
      // One JSON line per entry with its level, like control and the host supervisor.
      log: logger,
      claudeVersion,
    }).catch((e: unknown) => {
      // Already logged by runAgent: control closed with a code reconnecting can't fix. Exit 2, like a config error.
      if (e instanceof AgentRejectedError) return 'rejected' as const;
      throw e;
    });
    if (result === 'rejected') return 2;
    return result && (result.status === 'failed' || result.status === 'blocked') ? 1 : 0;
  }

  return usageError(`unknown command: ${cmd}`);
}

/**
 * `warm`: a warm container's app booted ahead of time; wait for the job's launch file and put its token in the
 * environment. Null: go on with `run --once`; a number: the exit code.
 */
async function takeLaunch(): Promise<number | null> {
  const file = process.env.ROVERQA_LAUNCH_FILE;
  if (!file) {
    log('warm: ROVERQA_LAUNCH_FILE is not set (the host supervisor sets it on warm containers).');
    return 2;
  }
  logger('info', 'warm: waiting for a job', { launch_file: file });
  await markReady(process.env.ROVERQA_WARM_READY_FILE);
  try {
    applyLaunch(await waitForLaunch(file), process.env);
    return null;
  } catch (e) {
    log(`warm: ${errorMessage(e)}`);
    return 1;
  }
}

/** `doctor`: every check as a row, with what is wrong in the config as failed rows instead of a crash. */
async function doctor({ cfg, error, controlUrlError }: ReturnType<typeof loadConfig>, jsonFlag: boolean): Promise<number> {
  if (error) log(`doctor: ${error}; checking without it`);
  let vision: ReturnType<typeof visionFromEnv> = null;
  let visionError: string | null = null;
  try {
    vision = visionFromEnv();
  } catch (e) {
    // A bad ROVERQA_VISION_* is a failed row of the table, not a crash before it.
    visionError = e instanceof AgentConfigError ? e.problemText : errorMessage(e);
  }
  const rows = await runDoctor({
    vision,
    visionError,
    claudeBin: cfg?.agent.claude_bin ?? process.env.ROVERQA_CLAUDE_BIN ?? 'claude',
    controlUrl: cfg?.agent.control_url ?? null,
    controlUrlError,
    perJob: process.env.ROVERQA_DOCTOR_PER_JOB === '1',
  });
  const json = jsonFlag || process.env.ROVERQA_DOCTOR_JSON === '1';
  process.stdout.write(`${json ? formatDoctorJson(rows) : formatDoctorTable(rows)}\n`);
  return rows.some((r) => r.status === 'fail') ? 1 : 0;
}

/**
 * The config, or why it can't be used. Without a file, a missing control URL is the usual first-start case and gets
 * the short hint in `run`; every other problem (a file that is missing, not JSON, or has a wrong value) is explained.
 */
function loadConfig(file: string | null): {
  cfg: ReturnType<typeof loadAgentConfig> | null;
  error: string | null;
  /** The control URL is set but unusable: doctor fails its row with this instead of saying it is not set. */
  controlUrlError: string | null;
} {
  try {
    return { cfg: loadAgentConfig(file), error: null, controlUrlError: null };
  } catch (e) {
    if (e instanceof AgentConfigError && !file && e.onlyMissing('control_url')) return { cfg: null, error: null, controlUrlError: null };
    const bad = e instanceof AgentConfigError ? e.problems.find((p) => p.path === 'control_url') : undefined;
    const fromEnv = !file && process.env.ROVERQA_CONTROL_URL;
    const controlUrlError = !bad
      ? null
      : fromEnv
        ? `ROVERQA_CONTROL_URL is not a valid URL: ${fromEnv}`
        : `control_url in ${file ?? 'the config'}: ${bad.message}`;
    return { cfg: null, error: errorMessage(e), controlUrlError };
  }
}

const FLAGS = {
  config: { type: 'string' },
  once: { type: 'boolean', default: false },
  'max-minutes': { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
  json: { type: 'boolean', default: false },
} as const;

/** The command's flags, or why they can't be read (an unknown flag, a missing value). */
function parseFlags(args: string[]) {
  try {
    return parseArgs({ args, options: FLAGS, allowPositionals: false }).values;
  } catch (e) {
    return errorMessage(e);
  }
}

/** A mistake on the command line: the problem and the usage, exit code 2 (like an unknown command). */
function usageError(problem: string): number {
  process.stderr.write(`${problem}\n${USAGE}\n`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
    if (process.argv[2] !== 'mcp') setTimeout(() => process.exit(code), 200).unref();
  },
  (e) => {
    log(`fatal: ${(e as Error).stack ?? e}`);
    process.exit(1);
  },
);
