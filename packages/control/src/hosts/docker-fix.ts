// The fix shown for a host whose supervisor can't reach Docker, picked from the error the supervisor reported
// (`connect EACCES /var/run/docker.sock`, `connect ENOENT <socket>`). The supervisor logs the same advice.

const DEFAULT_SOCKET = '/var/run/docker.sock';

export function dockerUnreachableFix(error: string | null): string {
  const socket = /\b(?:EACCES|ENOENT|ECONNREFUSED) (\/\S+)/.exec(error ?? '')?.[1] ?? DEFAULT_SOCKET;
  if (/EACCES|permission denied/i.test(error ?? '')) {
    return `The supervisor has no permission to use the Docker socket ${socket}: run it as root, add it to the socket's group (\`--group-add\`), or point ROVERQA_DOCKER_SOCKET at a rootless Docker socket it owns.`;
  }
  return `Start the supervisor with \`-v /var/run/docker.sock:${socket}\` and check that Docker runs.`;
}
