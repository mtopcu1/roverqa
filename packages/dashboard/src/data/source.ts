// Picks the data source: real control (default) or the sample dataset (VITE_DATA=fixtures).
import { type Api, createHttpApi } from './api.js';

export async function createApi(): Promise<Api> {
  if (import.meta.env.VITE_DATA === 'fixtures') {
    const { loadFixtureApi } = await import('./fixture-bundle.js');
    const q = new URLSearchParams(window.location.search);
    const speed = Number(q.get('speed') ?? import.meta.env.VITE_REPLAY_SPEED ?? 3);
    // ?file_error=1: filing fails the way control reports a GitHub error (e2e of the readable message).
    const fileIssueError = q.has('file_error')
      ? 'GitHub: no access to example-org/taskboard (404 while writing the evidence branch): check the repo name, and that the GitHub App is installed on this repo'
      : undefined;
    return loadFixtureApi({ speed: Number.isFinite(speed) && speed >= 0 ? speed : 3, fileIssueError });
  }
  return createHttpApi({ baseUrl: import.meta.env.VITE_CONTROL_URL ?? '' });
}
