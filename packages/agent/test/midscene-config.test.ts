import { describe, expect, it } from 'vitest';
import { MIDSCENE_MAX_TOKENS, midsceneModelConfig } from '../src/runtime/browser.js';
import { JobSecrets } from '../src/util/secrets.js';
import { visionEndpoint } from './helpers/fixtures.js';

describe('Midscene model config', () => {
  it('caps the output tokens of every Midscene call (hosted endpoints reserve the full window otherwise)', () => {
    const ep = visionEndpoint('http://vision.test/v1');
    const cfg = midsceneModelConfig(ep, ep, new JobSecrets([], {}));
    expect(JSON.parse(cfg.MIDSCENE_MODEL_EXTRA_BODY_JSON!)).toEqual({ max_tokens: MIDSCENE_MAX_TOKENS });
    expect(JSON.parse(cfg.MIDSCENE_LOCATE_MODEL_EXTRA_BODY_JSON!)).toEqual({ max_tokens: MIDSCENE_MAX_TOKENS });
    expect(cfg.MIDSCENE_MODEL_REASONING_ENABLED).toBe('false');
  });
});
