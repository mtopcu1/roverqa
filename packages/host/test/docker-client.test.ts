// The Docker client's request lines for stop and remove, against a recording transport: the grace period goes to
// Docker in seconds, and a remove forces a running container out and takes its anonymous volumes with it.
import { describe, expect, it } from 'vitest';
import { Docker, type DockerTransport } from '../src/docker.js';

function recording(status = 204): { docker: Docker; calls: string[] } {
  const calls: string[] = [];
  const transport: DockerTransport = async (method, path) => {
    calls.push(`${method} ${path}`);
    return { status, body: Buffer.alloc(0) };
  };
  return { docker: new Docker(transport), calls };
}

describe('Docker client requests', () => {
  it('stop sends the grace period in whole seconds, rounded up', async () => {
    const { docker, calls } = recording();
    await docker.stop('c0ffee', 10_000);
    await docker.stop('c0ffee', 10_500);
    await docker.stop('c0ffee', 0);
    expect(calls).toEqual(['POST /containers/c0ffee/stop?t=10', 'POST /containers/c0ffee/stop?t=11', 'POST /containers/c0ffee/stop?t=0']);
  });

  it('remove forces a running container out and removes its volumes', async () => {
    const { docker, calls } = recording();
    await docker.remove('c0ffee');
    expect(calls).toEqual(['DELETE /containers/c0ffee?force=true&v=true']);
  });

  it('a container that is already gone is fine for stop and remove', async () => {
    const { docker } = recording(404);
    await expect(docker.stop('gone', 1_000)).resolves.toBeUndefined();
    await expect(docker.remove('gone')).resolves.toBeUndefined();
  });
});
