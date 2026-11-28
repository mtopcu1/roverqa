// roverqa-host: `run` (default; join on first start, then serve control) and `version`.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { buildInfo } from '@roverqa/shared';
import { DEFAULT_DOCKER_SOCKET, Docker, unixTransport } from './docker.js';
import { parseEnv } from './env.js';
import { DEFAULT_STATE_DIR, Supervisor } from './supervisor.js';

const HELP = `roverqa-host: Rover QA agent host supervisor. Dials out to control; starts one agent container per job.

usage:
  roverqa-host [run]
  roverqa-host version

environment:
  ROVERQA_CONTROL_URL        control URL as this host reaches it (required)
  ROVERQA_JOIN_TOKEN         single-use join token from "Add host" (first start only)
  ROVERQA_JOIN_TOKEN_FILE    file with the join token, when ROVERQA_JOIN_TOKEN is not set (compose bootstrap)
  ROVERQA_STATE_DIR          where the host credential is kept (default ${DEFAULT_STATE_DIR})
  ROVERQA_DOCKER_SOCKET      Docker Engine socket (default ${DEFAULT_DOCKER_SOCKET})
  ROVERQA_AGENT_CONTROL_URL  control URL for agent containers, if not ROVERQA_CONTROL_URL
  ROVERQA_AGENT_NETWORK      Docker network for agent containers; "self" = the supervisor container's network
  ROVERQA_AGENT_SHM_MB       /dev/shm size of agent containers in MB, 64-65536 (default 1024)
  ROVERQA_SELF_CONTAINER     this supervisor's container id, if /proc/self/mountinfo doesn't show it (self-update)`;

function version(): string {
  // An image from the release workflow carries its version and commit; a source checkout falls back to package.json.
  if (process.env.ROVERQA_VERSION || process.env.ROVERQA_GIT_SHA) return buildInfo(process.env).label;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

function log(level: string, msg: string, extra?: Record<string, unknown>): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra });
  if (level === 'error' || level === 'warn') console.error(line);
  else if (level !== 'debug') console.log(line);
}

/** Inside a container, HOSTNAME is the container id prefix unless --hostname was set. */
function selfContainerId(fallback: string | null): string | null {
  try {
    const cg = readFileSync('/proc/self/mountinfo', 'utf8');
    const m = /\/containers\/([0-9a-f]{64})\//.exec(cg);
    if (m) return m[1]!;
  } catch {
    // not linux
  }
  return fallback ?? (process.env.HOSTNAME ? hostname() : null);
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0] ?? 'run';
  if (cmd === 'version' || cmd === '--version') {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (cmd !== 'run') {
    process.stderr.write(`unknown command ${cmd}\n\n${HELP}\n`);
    return 2;
  }
  let env: ReturnType<typeof parseEnv>;
  try {
    env = parseEnv(process.env);
  } catch (e) {
    log('error', `bad environment: ${(e as Error).message}`);
    return 2;
  }
  const sup = new Supervisor({
    controlUrl: env.controlUrl,
    joinToken: env.joinToken,
    joinTokenFile: env.joinTokenFile,
    stateDir: env.stateDir,
    docker: new Docker(unixTransport(env.dockerSocket)),
    version: version(),
    agentControlUrl: env.agentControlUrl,
    agentNetwork: env.agentNetwork,
    agentShmMb: env.agentShmMb,
    selfContainerId: selfContainerId(env.selfContainer),
    log,
  });
  // As PID 1 in a container, Node has no default action for SIGTERM: without these, `docker stop` waits 10 s and
  // SIGKILLs. Stop cleanly instead (normal close to control, no reconnect).
  const onSignal = (signal: NodeJS.Signals) => {
    log('info', `${signal}: stopping`);
    sup.stop();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  log('info', 'roverqa-host starting', { version: version(), control_url: env.controlUrl });
  return sup.serve();
}

const code = await main(process.argv.slice(2));
process.exitCode = code;
// Pending Docker long-polls (`docker wait` on agent containers) would keep the process alive: leave once logs flushed.
setTimeout(() => process.exit(code), 200).unref();
