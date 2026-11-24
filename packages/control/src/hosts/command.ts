// The copy-paste command shown by "Add host", with the control URL and the join token filled in.
import type { HostPlatform } from '@roverqa/shared';

/** Supervisor image used in the docker command. Override with ROVERQA_HOST_IMAGE (e.g. a registry tag). */
export const DEFAULT_SUPERVISOR_IMAGE = 'roverqa/host:latest';

const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

export function enrollCommand(platform: Exclude<HostPlatform, 'manual'>, controlUrl: string, joinToken: string, image: string): string {
  if (platform === 'docker') {
    return [
      'docker run -d --name roverqa-host --restart unless-stopped \\',
      '  -v /var/run/docker.sock:/var/run/docker.sock \\',
      '  -v roverqa-host:/var/lib/roverqa-host \\',
      `  -e ROVERQA_CONTROL_URL=${q(controlUrl)} \\`,
      `  -e ROVERQA_JOIN_TOKEN=${q(joinToken)} \\`,
      `  ${image}`,
    ].join('\n');
  }
  // Native installers are not built yet (W2 scope is docker); the token works the same way once they are.
  return `roverqa-host join --url ${q(controlUrl)} --token ${q(joinToken)}`;
}
