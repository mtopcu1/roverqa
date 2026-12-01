// The two project settings that bend queue order in Runs.assignQueued: slots reserved for verification
// (Project.reserve_verification_slots) and the burst of verification after which a waiting discovery or mission job
// goes next (Project.verification_burst).
import { isVerification, type Job, type ProjectConfig } from '@roverqa/shared';

type ProjectOf = (projectId: string) => Pick<ProjectConfig, 'reserve_verification_slots' | 'verification_burst'>;

/** A project's setting, or 0 for a removed project (its jobs fail on assignment anyway). */
function setting(project: ProjectOf, projectId: string, key: keyof ReturnType<ProjectOf>): number {
  try {
    return project(projectId)[key];
  } catch {
    return 0;
  }
}

/** Reserved verification slots per project, read once per dispatch pass. */
export function reserveLookup(project: ProjectOf): (projectId: string) => number {
  const cache = new Map<string, number>();
  return (projectId) => {
    const n = cache.get(projectId) ?? setting(project, projectId, 'reserve_verification_slots');
    cache.set(projectId, n);
    return n;
  };
}

/**
 * Counts verification jobs started in a row while a discovery or mission job waited. At the waiting job's project's
 * `verification_burst`, that job goes next, reserved slot or not, so a burst of replays can't hold discovery back.
 */
export class VerificationBursts {
  private streak = 0;

  constructor(private readonly project: ProjectOf) {}

  /**
   * Moves the discovery or mission job that has waited longest to the front of the queue once the burst is used up.
   * `favoured` is that job (it skips the reserve); call `started` for every job the pass starts.
   */
  favour(queued: Job[]): { favoured: Job | null; started: (job: Job) => void } {
    const waiting = queued.find((j) => !isVerification(j.kind)) ?? null;
    const burst = waiting ? setting(this.project, waiting.project_id, 'verification_burst') : 0;
    const favoured = waiting && burst > 0 && this.streak >= burst ? waiting : null;
    if (favoured) queued.splice(0, queued.length, favoured, ...queued.filter((j) => j !== favoured));
    const started = (job: Job) => {
      if (!isVerification(job.kind)) this.streak = 0;
      else if (waiting) this.streak++;
    };
    return { favoured, started };
  }
}
