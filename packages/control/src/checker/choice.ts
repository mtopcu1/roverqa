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

/**
 * Ask the engine now, so a run about to start is chosen on what the engine says now and not on an answer from
 * minutes ago. An engine that does not answer is not an error here: the client then holds no agreed contract, and
 * the run starts with the built-in checker.
 */
export async function refreshChoice(engine: Pick<EngineForChoice, 'enabled' | 'check'>): Promise<void> {
  if (!engine.enabled) return;
  await engine.check();
}
