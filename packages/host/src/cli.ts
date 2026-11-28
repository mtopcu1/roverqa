// roverqa-host: `run` (default; join on first start, then serve control) and `version`.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { DEFAULT_DOCKER_SOCKET, Docker, unixTransport } from './docker.js';
import { DEFAULT_STATE_DIR, FatalError, Supervisor } from './supervisor.js';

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
  ROVERQA_AGENT_SHM_MB       /dev/shm size of agent containers (default 1024)`;

function version(): string {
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
function selfContainerId(): string | null {
  try {
    const cg = readFileSync('/proc/self/mountinfo', 'utf8');
    const m = /\/containers\/([0-9a-f]{64})\//.exec(cg);
    if (m) return m[1]!;
  } catch {
    // not linux
  }
  return process.env.ROVERQA_SELF_CONTAINER ?? (process.env.HOSTNAME ? hostname() : null);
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
  const controlUrl = process.env.ROVERQA_CONTROL_URL;
  if (!controlUrl) {
    log('error', 'set ROVERQA_CONTROL_URL (the URL of control as this host reaches it)');
    return 2;
  }
  const sup = new Supervisor({
    controlUrl,
    joinToken: process.env.ROVERQA_JOIN_TOKEN || null,
    joinTokenFile: process.env.ROVERQA_JOIN_TOKEN_FILE || null,
    stateDir: process.env.ROVERQA_STATE_DIR || DEFAULT_STATE_DIR,
    docker: new Docker(unixTransport(process.env.ROVERQA_DOCKER_SOCKET || DEFAULT_DOCKER_SOCKET)),
    version: version(),
    agentControlUrl: process.env.ROVERQA_AGENT_CONTROL_URL || null,
    agentNetwork: process.env.ROVERQA_AGENT_NETWORK || null,
    agentShmMb: process.env.ROVERQA_AGENT_SHM_MB ? Number(process.env.ROVERQA_AGENT_SHM_MB) : 1024,
    selfContainerId: selfContainerId(),
    log,
  });
  // As PID 1 in a container, Node has no default action for SIGTERM: without these, `docker stop` waits 10 s and
  // SIGKILLs. Stop cleanly instead (normal close to control, no reconnect).
  let stopped = false;
  let wakeFatal: (() => void) | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    log('info', `${signal}: stopping`);
    stopped = true;
    sup.stop();
    wakeFatal?.();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  log('info', 'roverqa-host starting', { version: version(), control_url: controlUrl });
  try {
    await sup.run();
    return 0;
  } catch (e) {
    log('error', (e as Error).message);
    if (stopped) return 0;
    // A fatal error must not crash-loop under --restart unless-stopped: wait, then exit non-zero.
    if (e instanceof FatalError)
      await new Promise<void>((r) => {
        const t = setTimeout(r, 60_000);
        wakeFatal = () => {
          clearTimeout(t);
          r();
        };
      });
    return stopped ? 0 : 1;
  }
}

const code = await main(process.argv.slice(2));
process.exitCode = code;
// Pending Docker long-polls (`docker wait` on agent containers) would keep the process alive: leave once logs flushed.
setTimeout(() => process.exit(code), 200).unref();
