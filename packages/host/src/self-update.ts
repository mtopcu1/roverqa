// Self-update (host.update with a supervisor image): a newer version of this supervisor's own image replaces its
// container, and the new supervisor removes the old one on start.
import { errorMessage, imageRepository } from '@roverqa/shared';
import type { Docker } from './docker.js';

export interface SelfUpdateDeps {
  docker: Pick<Docker, 'inspect' | 'rename' | 'create' | 'start' | 'remove' | 'list'>;
  /** This supervisor's own container id; null when not in a container. */
  selfContainerId: string | null;
  /** Pull the image (always, not only when missing). */
  pull: (image: string) => Promise<void>;
  now: () => Date;
  log: (level: 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;
}

const selfName = (name: string) => name.replace(/^\//, '');

/**
 * Best-effort self-update: pull the new image, rename this container out of the way, start a copy of it from the
 * new image (same env, mounts, restart policy, network), then let the new supervisor remove this one.
 */
export async function replaceSelf(d: SelfUpdateDeps, image: string, beforeSwitch: () => void): Promise<void> {
  const id = d.selfContainerId;
  const self = id ? await d.docker.inspect(id) : null;
  if (!self) throw new Error('the supervisor does not run in a container it can see; update it by hand (docker pull + docker run)');
  // The new container gets this one's Docker socket and credential: only a newer version of the same image may
  // take over, never an image control names freely (that would be root on this machine for whoever runs control).
  const own = self.Config.Image ? imageRepository(self.Config.Image) : null;
  if (!own || imageRepository(image) !== own)
    throw new Error(`refusing to replace the supervisor with ${image}: only ${own ?? 'its own image'} tags are allowed; update it by hand`);
  await d.pull(image);
  const name = selfName(self.Name);
  const old = `${name}-old-${d.now().getTime()}`;
  await d.docker.rename(self.Id, old);
  let newId: string | null = null;
  try {
    newId = await d.docker.create(name, {
      Image: image,
      Env: self.Config.Env ?? [],
      Cmd: self.Config.Cmd ?? undefined,
      Labels: self.Config.Labels ?? {},
      HostConfig: self.HostConfig,
    });
    beforeSwitch();
    await d.docker.start(newId);
  } catch (e) {
    if (newId) await d.docker.remove(newId).catch(() => {});
    await d.docker.rename(self.Id, name).catch(() => {});
    throw e;
  }
  d.log('info', 'started the updated supervisor; this one will be removed by it', { image });
}

/** On start: remove a previous supervisor container left behind by a self-update (`<name>-old-<ts>`). */
export async function cleanupOldSelf(d: SelfUpdateDeps): Promise<void> {
  const id = d.selfContainerId;
  if (!id) return;
  try {
    const self = await d.docker.inspect(id);
    if (!self) return;
    const name = selfName(self.Name);
    for (const c of await d.docker.list({ name: [`${name}-old-`] })) {
      if (c.Id === self.Id || !c.Names.some((n) => selfName(n).startsWith(`${name}-old-`))) continue;
      await d.docker.remove(c.Id);
      d.log('info', 'removed the previous supervisor container', { name: c.Names[0] });
    }
  } catch (e) {
    d.log('warn', 'could not clean up the previous supervisor', { error: errorMessage(e) });
  }
}
