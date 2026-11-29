import { describe, expect, it } from 'vitest';
import { JobSecrets } from '../src/util/secrets.js';

const VISION = 'secret:ROVERQA_VISION_API_KEY';

describe('job secrets', () => {
  it('each job resolves its own values, whatever another job holds or when it ends', () => {
    const a = new JobSecrets([{ ref: VISION, value: 'key-A' }], {});
    const c = new JobSecrets([{ ref: VISION, value: 'key-C' }], {});
    expect(a.resolve(VISION)).toBe('key-A');
    expect(c.resolve(VISION)).toBe('key-C');
    expect(c.resolve('secret:X')).toBeNull();
  });

  it('env refs come from the environment the job was given', () => {
    expect(new JobSecrets([], { K: 'v' }).resolve('env:K')).toBe('v');
    expect(new JobSecrets([], {}).resolve('env:K')).toBeNull();
  });
});
