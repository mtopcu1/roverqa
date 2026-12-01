// What to tell an operator about a Docker failure: the daemon's own words (without the Engine API request in front
// of them) and a fix picked by what went wrong. Used by the supervisor's log, agent starts and the host doctor.
import { errorMessage } from '@roverqa/shared';
import { DEFAULT_DOCKER_SOCKET } from './docker.js';

/** The fix when Docker can't be reached at `socket`: a permission problem or a socket that isn't there. */
export function dockerUnreachableFix(error: string, socket = DEFAULT_DOCKER_SOCKET): string {
  // nosemgrep: regex_dos -- constant literal alternation, linear
  if (/EACCES|permission denied/i.test(error)) {
    return `The supervisor has no permission to use the Docker socket ${socket}: run it as root, add it to the socket's group (--group-add $(stat -c %g ${socket})), or point ROVERQA_DOCKER_SOCKET at a rootless Docker socket it owns.`;
  }
  return `Mount the host's Docker socket at ${socket} (-v /var/run/docker.sock:${socket}) and check that Docker runs.`;
}

/**
 * A Docker error in user words: `docker POST /containers/create: 404 network x not found` becomes
 * `network x not found`, with a fix when the cause is known (a missing network or image), else null.
 */
export function dockerProblem(e: unknown): { detail: string; fix: string | null } {
  const detail = errorMessage(e).replace(/^docker [A-Z]+ \S+: (\d{3} )?/, '');
  if (/network \S+ not found/i.test(detail)) {
    return {
      detail,
      fix: 'Set ROVERQA_AGENT_NETWORK on the host to an existing network (docker network ls), or to "self" for the supervisor\'s own network.',
    };
  }
  if (/no such image/i.test(detail)) {
    return {
      detail,
      fix: 'Pull or load the agent image on this host (docker pull / docker load), or push it to a registry this host can pull from.',
    };
  }
  return { detail, fix: null };
}
