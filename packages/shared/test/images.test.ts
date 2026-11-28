import { describe, expect, it } from 'vitest';
import { type DoctorCheck, imageRepository, splitImage, worstStatus } from '../src/index.js';

describe('image references', () => {
  it.each([
    ['roverqa/agent', 'roverqa/agent', 'latest', 'roverqa/agent'],
    ['roverqa/agent:1.2.3', 'roverqa/agent', '1.2.3', 'roverqa/agent'],
    ['registry.example.com:5000/team/agent', 'registry.example.com:5000/team/agent', 'latest', 'registry.example.com:5000/team/agent'],
    ['registry.example.com:5000/team/agent:2', 'registry.example.com:5000/team/agent', '2', 'registry.example.com:5000/team/agent'],
    ['ghcr.io/o/roverqa/host@sha256:abc', 'ghcr.io/o/roverqa/host@sha256:abc', '', 'ghcr.io/o/roverqa/host'],
    ['ghcr.io/o/roverqa/host:0.2.0@sha256:abc', 'ghcr.io/o/roverqa/host:0.2.0@sha256:abc', '', 'ghcr.io/o/roverqa/host'],
    ['docker.io/library/alpine:3', 'docker.io/library/alpine', '3', 'alpine'],
    ['Index.Docker.IO/RoverQA/Host:1', 'Index.Docker.IO/RoverQA/Host', '1', 'roverqa/host'],
  ])('%s', (image, fromImage, tag, repo) => {
    expect(splitImage(image)).toEqual({ fromImage, tag });
    expect(imageRepository(image)).toBe(repo);
  });
});

describe('worstStatus', () => {
  const c = (status: DoctorCheck['status']): DoctorCheck => ({ check: 'x', status, detail: '', fix: null });
  it('is fail over warn over ok; ok when empty', () => {
    expect(worstStatus([])).toBe('ok');
    expect(worstStatus([c('ok'), c('warn')])).toBe('warn');
    expect(worstStatus([c('warn'), c('fail'), c('ok')])).toBe('fail');
  });
});
