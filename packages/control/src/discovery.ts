// Code discovery status (spec §7.7). The runner that has Claude read the target repo and write seed screens is a
// later step; control already tracks the request so the setup wizard works end to end. Plug a runner in via `runner`.
import type { ApiResponse } from '@roverqa/shared';
import type { SettingsStore } from './settings.js';
import type { RawStore } from './store/raw.js';

type Status = ApiResponse<'getCodeDiscovery'>;

export interface CodeDiscoveryRunner {
  /** Start reading `source`; report progress through `update`. */
  start(projectId: string, source: string, notes: string | null, update: (patch: Partial<Status>) => void): void;
}

export class CodeDiscovery {
  runner: CodeDiscoveryRunner | null = null;

  constructor(
    private settings: SettingsStore,
    private store: RawStore,
  ) {}

  status(projectId: string): Status {
    this.store.project(projectId);
    const raw = this.settings.getInternal(`code_discovery:${projectId}`);
    return raw
      ? (JSON.parse(raw) as Status)
      : {
          project_id: projectId,
          status: 'idle',
          source: null,
          started_at: null,
          ended_at: null,
          screens_found: 0,
          routes_found: 0,
          error: null,
        };
  }

  private save(s: Status): Status {
    this.settings.setInternal(`code_discovery:${s.project_id}`, JSON.stringify(s));
    return s;
  }

  start(projectId: string, source: string, notes: string | null): Status {
    const cur = this.status(projectId);
    if (cur.status === 'queued' || cur.status === 'running') return cur;
    const s = this.save({
      ...cur,
      status: 'queued',
      source,
      started_at: null,
      ended_at: null,
      screens_found: 0,
      routes_found: 0,
      error: null,
    });
    this.runner?.start(projectId, source, notes, (patch) => this.save({ ...this.status(projectId), ...patch }));
    return s;
  }
}
