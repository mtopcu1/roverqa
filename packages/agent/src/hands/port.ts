// The browser port: the raw browser behind one interface (BrowserHands on the web, fakes in tests). The hands
// (hands/hands.ts) own everything on top of it that the explorer and the replayer must do the same way.
import type { InfraError, Rect } from '@roverqa/shared';
import type { MappedSubSteps } from './dump.js';

export type ScrollDirection = 'up' | 'down' | 'left' | 'right';
export type ScrollAmount = 'page' | 'half' | 'to_end';

export interface ActOutcome {
  status: 'ok' | 'failed' | 'partial';
  summary: string | null;
  error: string | null;
  mapped: MappedSubSteps;
  ms: number;
  /**
   * Set when the act failed because the vision service refused or didn't answer (docs/reference/infra-errors.md): not
   * the app's doing, and not a broken path. Missing otherwise.
   */
  infra?: InfraError | null;
}

export interface ActOptions {
  timeoutMs: number;
  /** Retry mode: force Midscene's deep-locate (crop + re-locate) for every target, not only small ones. */
  deepLocate?: boolean;
  /**
   * Called right before each input of the act reaches the page (after its locate), and the input waits for it: the
   * hands start watching the screen here (hands/reaction.ts). `name`: the device action ("Tap", "Input", ...), so the
   * hands can match each input to its sub-step. Ports that can't tell ignore it.
   */
  onInput?: (name?: string) => Promise<void>;
}

export interface LocateOptions {
  /**
   * Refine a small target with deep-locate's cropped second pass (vision cost `crop_when_region_known`), as the
   * pointer actions of an act are. Ports without deep-locate ignore it.
   */
  deep?: boolean;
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

export interface BrowserPort {
  readonly viewport: { width: number; height: number };
  /** Viewport-only PNG (no full-page captures, SPEC §20). */
  screenshot(): Promise<Buffer>;
  /**
   * One Midscene aiAct. Callers go through the credential hands (masking/hands.ts), which substitute `{{cred:name}}`
   * references before an adapter sees the instruction and mask what it reports.
   */
  act(instruction: string, opts: ActOptions): Promise<ActOutcome>;
  /**
   * Replay recorded Midscene flow entries (route_to, spec §21.5) without planning: each entry is one locate + action.
   * Falls back to nothing; the caller decides what to do when it fails.
   */
  replay(entries: Record<string, unknown>[], opts: ActOptions): Promise<ActOutcome>;
  /**
   * Locate one element by description (one vision call; a second, cropped one with `deep`). Null when not found;
   * throws an InfraFailure (vision/infra.ts) when the vision service refused, which is not "not found".
   */
  locate(prompt: string, opts?: LocateOptions): Promise<{ center: [number, number]; rect: Rect } | null>;
  /** Move the pointer onto a point (hover pre-check, spec §21.4). */
  hoverAt(point: [number, number]): Promise<void>;
  /** Move the pointer to a neutral spot, so hover effects don't pollute screenshots. */
  parkPointer(): Promise<void>;
  scroll(direction: ScrollDirection, amount: ScrollAmount): Promise<void>;
  /**
   * Browser-level actions Midscene can't do: history Back, a page reload (repro setup steps), a narrow (mobile) window
   * and restoring the persona's size. Optional: hands without it leave such instructions to Midscene.
   */
  browserAction?(action: 'back' | 'reload' | 'resize_narrow' | 'resize_restore'): Promise<{ ok: boolean; detail: string }>;
  stats(): VisionCallStats;
  /** A date / time input that didn't take the intended value (see typed-value.ts). */
  noteTypedMismatch?(message: string): void;
  /** The mismatches noted since the last call, and clear them. */
  takeTypedMismatches?(): string[];
  close(): Promise<void>;
}

/** How long a browser gets to close before the job goes on without it. */
export const HANDS_CLOSE_TIMEOUT_MS = 10_000;

/**
 * Close the hands, but wait at most `ms`: a browser that hangs on close must not keep a job from sending its terminal
 * status. A browser that hangs is left running until the agent exits. Never throws.
 */
export async function closeWithin(hands: BrowserPort, ms = HANDS_CLOSE_TIMEOUT_MS, log?: (msg: string) => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((r) => {
    timer = setTimeout(() => r('late'), ms);
  });
  try {
    const r = await Promise.race([
      hands.close().then(
        () => 'closed' as const,
        () => 'closed' as const,
      ),
      late,
    ]);
    if (r === 'late') log?.(`warning: the browser did not close within ${+(ms / 1000).toFixed(1)} s; going on without it`);
  } finally {
    clearTimeout(timer);
  }
}
