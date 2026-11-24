// Picks the data source: real control (default) or the sample dataset (VITE_DATA=fixtures).
import { type Api, createHttpApi } from './api.js';

export async function createApi(): Promise<Api> {
  if (import.meta.env.VITE_DATA === 'fixtures') {
    const { loadFixtureApi } = await import('./fixture-bundle.js');
    const q = new URLSearchParams(window.location.search);
    const speed = Number(q.get('speed') ?? import.meta.env.VITE_REPLAY_SPEED ?? 3);
    return loadFixtureApi({ speed: Number.isFinite(speed) && speed >= 0 ? speed : 3 });
  }
  return createHttpApi({ baseUrl: import.meta.env.VITE_CONTROL_URL ?? '' });
}
