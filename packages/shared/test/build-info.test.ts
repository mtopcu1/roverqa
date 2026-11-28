import { describe, expect, it } from 'vitest';
import { buildInfo } from '../src/build-info.js';

describe('buildInfo', () => {
  it('reads the version and commit the image was built with', () => {
    expect(buildInfo({ ROVERQA_VERSION: '1.2.3', ROVERQA_GIT_SHA: 'abc1234def5678900000' })).toEqual({
      version: '1.2.3',
      git_sha: 'abc1234def56',
      label: '1.2.3 (abc1234)',
    });
  });
  it('says dev for a build without them, never a made-up number', () => {
    expect(buildInfo({})).toEqual({ version: 'dev', git_sha: null, label: 'dev' });
    expect(buildInfo({ ROVERQA_VERSION: ' ', ROVERQA_GIT_SHA: '' }).label).toBe('dev');
    expect(buildInfo({ ROVERQA_GIT_SHA: 'abc1234def' }).label).toBe('dev (abc1234)');
  });
});
