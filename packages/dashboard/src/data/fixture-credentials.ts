// Fixture credentials (Settings › Target app › Credentials): two sample test-account entries, listed, set and deleted
// in memory the way control answers listCredentials, putCredential and deleteCredential. Values are never kept.
import type { ApiResponse } from '@roverqa/shared';
import type { FixtureHandlers } from './fixture-serve.js';

export function fixtureCredentials(createdAt: string, now: () => number): FixtureHandlers {
  const credentials: ApiResponse<'listCredentials'> = [
    {
      name: 'demo-user.email',
      description: 'Sign-in email of the demo user',
      mask_in_screenshots: false,
      has_value: true,
      updated_at: createdAt,
    },
    {
      name: 'demo-user.password',
      description: 'Password of the demo user',
      mask_in_screenshots: true,
      has_value: true,
      updated_at: createdAt,
    },
  ];
  return {
    listCredentials: () => credentials,
    putCredential: (a) => {
      const name = a.params!.name;
      const meta = {
        name,
        description: a.body?.description ?? '',
        mask_in_screenshots: a.body?.mask_in_screenshots ?? true,
        has_value: true,
        updated_at: new Date(now()).toISOString(),
      };
      const i = credentials.findIndex((c) => c.name === name);
      if (i >= 0) credentials[i] = meta;
      else credentials.push(meta);
      return meta;
    },
    deleteCredential: (a) => {
      const i = credentials.findIndex((c) => c.name === a.params?.name);
      if (i >= 0) credentials.splice(i, 1);
      return { ok: true };
    },
  };
}
