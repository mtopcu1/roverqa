// What a module gets when control wires it to the checker seam. Control calls the `register` hook of every part it
// is given (`registerCheckerModules` below): a module that has work behind the seam (an adapter to register, a periodic task that
// asks the checker of a run) takes it from here, so the wiring of control does not change when such a module is added.
//
// This file names no module that registers, so a module can import it without an import cycle.
import type { EngineSettings, Logger, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { RawStore } from '../store/raw.js';
import type { Clock } from '../util/clock.js';
import type { Checkers } from './checkers.js';
import type { EngineCalls } from './engine.js';

export interface CheckerHost {
  readonly checkers: Checkers;
  /** The engine's record routes. Calls throw while the engine is off or does not answer. */
  readonly engineCalls: EngineCalls;
  /** The engine's config, read now. */
  engineSettings(): EngineSettings;
  /** Why the engine adapter's last question got no answer; null while it answers. */
  engineWaiting(): Unknown | null;
  readonly store: RawStore;
  readonly db: Db;
  readonly clock: Clock;
  readonly bus: EventBus;
  readonly log: Logger;
  /** A periodic task that runs from `Control.start()` until `stop()`. A task that throws is logged, never fatal. */
  every(task: string, ms: number, fn: () => unknown): void;
}

/** A module or a service with work behind the seam. */
export interface CheckerModule {
  register(host: CheckerHost): void;
}

function hasRegister(part: object): part is CheckerModule {
  return 'register' in part && typeof part.register === 'function';
}

/**
 * Call the `register` hook of every part that has one, in the order given. A part is a module (its exported
 * `register` function) or a service object (its `register` method). A part without the hook is skipped.
 */
export function registerCheckerModules(host: CheckerHost, parts: readonly object[]): number {
  let called = 0;
  for (const part of parts) {
    if (!hasRegister(part)) continue;
    part.register(host);
    called++;
  }
  return called;
}
