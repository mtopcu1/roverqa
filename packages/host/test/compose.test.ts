// The two compose stacks share control and bootstrap. Renders both with `docker compose config` (no daemon needed)
// and checks they haven't drifted apart. Skipped where docker compose isn't installed.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DEPLOY = fileURLToPath(new URL('../../../deploy', import.meta.url));
const hasCompose = (() => {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

type Service = { environment?: Record<string, string>; [k: string]: unknown };
function render(file: string, extra: Record<string, string> = {}): Record<string, Service> {
  const env = {
    ...extra,
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
    ROVERQA_ADMIN_PASSWORD: 'p',
    ROVERQA_ENCRYPTION_KEY: 'k',
    ROVER_VISION_BASE_URL: 'http://vision.example/v1',
    ROVER_VISION_MODEL: 'm',
  };
  // --env-file /dev/null: ignore a developer's deploy/.env.
  const out = execFileSync('docker', ['compose', '--env-file', '/dev/null', '-f', join(DEPLOY, file), 'config', '--format', 'json'], {
    env,
    encoding: 'utf8',
  });
  return (JSON.parse(out) as { services: Record<string, Service> }).services;
}

describe.skipIf(!hasCompose)('compose stacks', () => {
  const plain = render('docker-compose.yml');
  const inside = render('app-inside-agent.yml');

  it('render the same control service', () => {
    expect(inside.control).toEqual(plain.control);
    expect(plain.control!.environment!.ROVERQA_HOST_IMAGE).toBe('ghcr.io/mtopcu1/roverqa/host:dev');
  });

  it('render the same bootstrap settings, apart from how the app is reached', () => {
    const perStack = new Set([
      'ROVERQA_APP_MODE',
      'ROVERQA_NEW_PROJECT_APP_MODE',
      'ROVERQA_APP_URL',
      'ROVERQA_APP_RESET_URL',
      'ROVERQA_APP_INSTANCES',
      'ROVERQA_AGENT_TOKEN_FILE',
    ]);
    const a = plain.bootstrap!.environment!;
    const b = inside.bootstrap!.environment!;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (perStack.has(k) || k.startsWith('ROVERQA_HOST_') || k === 'ROVERQA_MAX_AGENTS') continue;
      expect([k, b[k]]).toEqual([k, a[k]]);
    }
    const { environment: _a, volumes: _va, ...restA } = plain.bootstrap!;
    const { environment: _b, volumes: _vb, ...restB } = inside.bootstrap!;
    expect(restB).toEqual(restA);
  });

  it("default the public URL (the Add host command's control URL) to the published port", () => {
    expect(plain.control!.environment!.ROVERQA_PUBLIC_URL).toBe('http://localhost:8640');
    for (const file of ['docker-compose.yml', 'app-inside-agent.yml'])
      expect(render(file, { ROVERQA_PORT: '9000' }).control!.environment!.ROVERQA_PUBLIC_URL, file).toBe('http://localhost:9000');
    expect(
      render('docker-compose.yml', { ROVERQA_PORT: '9000', ROVERQA_PUBLIC_URL: 'http://10.0.0.5:9000' }).control!.environment!
        .ROVERQA_PUBLIC_URL,
    ).toBe('http://10.0.0.5:9000');
  });

  it('pass ROVERQA_APP_MODE to bootstrap only when it is set, so a mode chosen in the dashboard stays', () => {
    expect(plain.bootstrap!.environment!.ROVERQA_APP_MODE).toBe('');
    expect(plain.bootstrap!.environment!.ROVERQA_NEW_PROJECT_APP_MODE).toBe('next_to_rover');
    expect(render('docker-compose.yml', { ROVERQA_APP_MODE: 'at_url' }).bootstrap!.environment!.ROVERQA_APP_MODE).toBe('at_url');
  });
});
