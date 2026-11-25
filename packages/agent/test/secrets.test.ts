import { afterEach, describe, expect, it } from 'vitest';
import { clearJobSecrets, holdJobSecrets, resolveSecretRef } from '../src/util/secrets.js';

const VISION = 'secret:ROVERQA_VISION_API_KEY';

describe('job secrets', () => {
  afterEach(() => clearJobSecrets());

  it('a nested job (the brain attempt of a repro job) puts the outer job secrets back when it ends', () => {
    const releaseOuter = holdJobSecrets([{ ref: VISION, value: 'outer-key' }]);
    const releaseInner = holdJobSecrets([
      { ref: VISION, value: 'outer-key' },
      { ref: 'secret:X', value: 'x' },
    ]);
    expect(resolveSecretRef('secret:X')).toBe('x');
    releaseInner();
    // Before the fix the inner runner cleared everything: the next repro attempt called vision with no key.
    expect(resolveSecretRef(VISION)).toBe('outer-key');
    expect(resolveSecretRef('secret:X')).toBeNull();
    releaseOuter();
    expect(resolveSecretRef(VISION)).toBeNull();
  });
});
