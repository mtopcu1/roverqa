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

  it('exists asks for a path in a container without reading it: 200 yes, 404 no (or the container is gone)', async () => {
    const yes = recording(200);
    expect(await yes.docker.exists('c0ffee', '/home/node/.roverqa-warm-ready')).toBe(true);
    expect(yes.calls).toEqual(['HEAD /containers/c0ffee/archive?path=%2Fhome%2Fnode%2F.roverqa-warm-ready']);
    expect(await recording(404).docker.exists('c0ffee', '/missing')).toBe(false);
    await expect(recording(500).docker.exists('c0ffee', '/x')).rejects.toThrow(/HEAD \/containers\/c0ffee\/archive: 500/);
  });
});
