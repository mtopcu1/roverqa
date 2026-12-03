// The checker of a run that starts now (I15): `engine` when the engine is configured, answered the last hello and
// both sides speak the records contract; `builtin` otherwise. Asked once, when the run row is written. The answer is
// stored on the run and never asked again for it: an engine that goes away later does not move a run to `builtin`.
import { type RunChecker, speaksRecords } from '@roverqa/shared';

/** What the choice reads of the engine client. `agreed` is null when the last call or hello was not answered. */
export interface EngineForChoice {
  readonly enabled: boolean;
  readonly agreed: { contract_version: number } | null;
  /** The health probe: one hello (when none is agreed) and one health request, past retries. Never rejects. */
  check(): Promise<unknown>;
}

export function chooseChecker(engine: Pick<EngineForChoice, 'enabled' | 'agreed'>): RunChecker {
  if (!engine.enabled) return 'builtin';
  const agreed = engine.agreed;
  return agreed !== null && speaksRecords(agreed.contract_version) ? 'engine' : 'builtin';
}

/** How long the answer of a fresh ask stands for the run that asked. */
export const CHOICE_FRESH_MS = 30_000;

/**
 * The choice for a run that starts now. A run about to start asks the engine first (`refresh`), and the checker
 * written on it is what the engine said then: the checks between the ask and the run row (they take real time) do
 * not turn an engine that just answered into "no agreed contract". Without a fresh ask (a run not started through
 * the preflight) the choice reads the client's last agreed contract.
 */
export class CheckerChoice {
  private asked: { checker: RunChecker; at: number } | null = null;

  constructor(
    private readonly engine: EngineForChoice,
    private readonly now: () => number,
  ) {}

  /** Ask the engine now. An engine that does not answer is not an error: the run starts with the built-in checker. */
  async refresh(): Promise<void> {
    if (!this.engine.enabled) {
      this.asked = null;
      return;
    }
    await this.engine.check();
    this.asked = { checker: chooseChecker(this.engine), at: this.now() };
  }

  choose(): RunChecker {
    const asked = this.asked;
    if (asked !== null && this.engine.enabled && this.now() - asked.at <= CHOICE_FRESH_MS) return asked.checker;
    return chooseChecker(this.engine);
  }
}
