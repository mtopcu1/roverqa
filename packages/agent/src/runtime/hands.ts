// "Hands and eyes" behind one interface, so the step recorder can be tested without a browser.
import type { MappedSubSteps } from './dump.js';

export type ScrollDirection = 'up' | 'down' | 'left' | 'right';
export type ScrollAmount = 'page' | 'half' | 'to_end';

export interface ActOutcome {
  status: 'ok' | 'failed' | 'partial';
  summary: string | null;
  error: string | null;
  mapped: MappedSubSteps;
  ms: number;
}

export interface VisionCallStats {
  /** Midscene model calls seen by the guard. */
  calls: number;
  /** Most images seen in one Midscene request before the guard trimmed it. */
  maxImagesSeen: number;
  /** Requests the guard had to trim to one image. */
  trimmed: number;
  maxPromptTokens: number;
  deepLocates: number;
}

export interface Hands {
  readonly viewport: { width: number; height: number };
  /** Viewport-only PNG (no full-page captures, SPEC §20). */
  screenshot(): Promise<Buffer>;
  /** One Midscene aiAct; `instruction` already has credential values substituted. */
  act(instruction: string, opts: { timeoutMs: number; credentials: { name: string; value: string }[] }): Promise<ActOutcome>;
  scroll(direction: ScrollDirection, amount: ScrollAmount): Promise<void>;
  stats(): VisionCallStats;
  close(): Promise<void>;
}
