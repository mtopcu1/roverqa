// The measured response times of a slow-response or no-reaction finding, one row per measurement. The dashboard shows
// them as a table on the finding page and control writes them into the issue's "Response time" section, so both say
// the same thing (docs/findings.md#slow-response-and-no-reaction).
import { type Finding, replayRound } from './model/findings.js';

/** One measurement: discovery, or a finished replay with the repro round it belongs to. */
export interface ResponseRow {
  id: string;
  /** The repro round (layer and hypothesis); null without a layered repro, and for discovery. */
  group: string | null;
  /** "Discovery" or "Replay N". */
  run: string;
  measured: string;
  /** Whether the replay reproduced the finding; null for discovery. */
  reproduced: boolean | null;
}

/** "1.8 s" for a time in ms. */
const secondsText = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** " · load 0.42": the host load a measurement was taken at (1-minute load average per CPU); '' when not recorded. */
function loadText(load: number | undefined): string {
  return load === undefined ? '' : ` · load ${load.toFixed(2)}`;
}

/** A replay's measurement; a second-click replay also says what the second click did; the host load it was measured at. */
function measuredText(
  r: { response_ms: number | null; second_click_ms?: number | null; grace_ms: number; host_load?: number },
  at: (ms: number | null) => string,
): string {
  const load = loadText(r.host_load);
  // A first-click replay whose element changed only after the grace period: a slow response, no second click made.
  if (r.second_click_ms === undefined && r.response_ms !== null && r.response_ms > r.grace_ms)
    return `${at(r.response_ms)} (after the grace period; no second click)${load}`;
  if (r.second_click_ms === undefined) return `${at(r.response_ms)}${load}`;
  const second = r.second_click_ms === null ? 'no change either' : `first change after ${r.second_click_ms} ms`;
  return `${at(r.response_ms)}; second click: ${second}${load}`;
}

/**
 * One row per measurement: discovery, then each finished replay, with the repro round it belongs to. Empty when the
 * finding was not timed.
 */
export function responseRows(
  f: Pick<Finding, 'timing' | 'repro_attempts'> & { repro_analysis?: Finding['repro_analysis'] },
): ResponseRow[] {
  const d = f.timing?.discovery;
  if (!d) return [];
  const at = (ms: number | null) => (ms == null ? `no change within ${secondsText(d.grace_ms)}` : `first change after ${ms} ms`);
  const discovery =
    d.reaction === 'second_click'
      ? `no change within ${secondsText(d.grace_ms)}; a second click worked`
      : d.reaction === 'none'
        ? `no change within ${secondsText(d.grace_ms)}, also not after a second click`
        : at(d.response_ms);
  return [
    { id: 'discovery', group: null, run: 'Discovery', measured: `${discovery}${loadText(d.host_load)}`, reproduced: null },
    ...f.repro_attempts
      .filter((a) => a.outcome !== null && a.outcome !== 'error')
      .map((a, i) => ({
        id: a.id,
        group: replayRound(f.repro_analysis, a.job_id),
        run: `Replay ${(a.index ?? i) + 1}`,
        measured: a.response ? measuredText(a.response, at) : 'not measured',
        reproduced: a.outcome === 'reproduced',
      })),
  ];
}
