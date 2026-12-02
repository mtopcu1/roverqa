// The mission's checklist during a session (explore/mission.ts holds the checklist itself): fed from every act, look
// and scroll, and checked when the brain calls done(). Kept out of session.ts, which only forwards to it.
import type { McpToolInput, McpToolOutput } from '@roverqa/shared';
import { MissionTracker } from '../explore/mission.js';
import type { LastObservation } from './observer.js';

export class MissionCheck {
  /** The mission's checklist from its goal; empty outside mission mode. */
  readonly tracker: MissionTracker;
  /** done() already sent the brain back once for the mission's missing checks. */
  private asked = false;

  constructor(
    ctx: { mode: 'mission' | 'discovery' | 'repro'; missionGoal?: string | null },
    private readonly count: (name: string) => void,
  ) {
    this.tracker = new MissionTracker(ctx.mode === 'mission' ? ctx.missionGoal : null);
  }

  /**
   * The mission's end. A mission declared completed while checks its goal asks for are missing is sent back once with
   * them: do them, or call done() again and say why. Whatever is still missing then goes into the summary, so the
   * job's result says what wasn't checked instead of passing over it. `end` records the accepted result.
   */
  done(a: McpToolInput<'done'>, end: (r: McpToolInput<'done'>) => void): McpToolOutput<'done'> {
    const missing = this.tracker.missing().map((c) => c.text);
    if (missing.length && a.outcome === 'completed' && !this.asked) {
      this.asked = true;
      this.count('mission.checks_missing');
      return { acknowledged: false, missing_checks: missing };
    }
    if (missing.length) this.count('mission.ended_with_missing_checks');
    end(missing.length ? { ...a, summary: `${a.summary} [mission checks not done: ${missing.join('; ')}]` } : a);
    return { acknowledged: true };
  }

  /**
   * A tool call finished on screen `o`. `act`: the brain's act() (instruction, and whether it did something: not
   * failed, not inert), noted before the screen so a verification of the act's own result counts.
   */
  note(o: LastObservation | null, act?: { instruction: string; ok: boolean }): void {
    if (act) this.tracker.noteAct(act.instruction, act.ok);
    if (!o || !this.tracker.checks.length) return;
    const d = o.description;
    this.tracker.noteScreen({
      name: o.location.name,
      area: d.app_area,
      title: d.title,
      nav: d.nav_selected,
      overlay: d.overlay,
      regions: d.regions,
      controls: d.primary_controls,
    });
  }
}
