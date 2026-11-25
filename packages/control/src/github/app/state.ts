// CSRF `state` for the manifest flow: random, bound to the admin session (or API token) that started it, single
// use, valid 10 minutes. In memory: a control restart mid-flow just means clicking Connect again.
import { createHash, randomBytes } from 'node:crypto';

export const STATE_TTL_MS = 10 * 60_000;

export interface FlowState {
  /** Who started the flow (hash of the session id, or the API token id). */
  binding: string;
  purpose: 'create' | 'install';
  /** The dashboard origin the flow started from (redirects go back there). */
  origin: string;
}

export const sessionBinding = (sessionId: string) => `session:${createHash('sha256').update(sessionId).digest('hex')}`;

export class FlowStates {
  private states = new Map<string, FlowState & { expires: number }>();
  constructor(private readonly now: () => number) {}

  issue(s: FlowState): string {
    this.sweep();
    const state = randomBytes(24).toString('base64url');
    this.states.set(state, { ...s, expires: this.now() + STATE_TTL_MS });
    return state;
  }

  /** The flow for `state` if it exists, is fresh, has this purpose and binding. Consumed either way. */
  consume(state: string | undefined, binding: string | null, purpose: FlowState['purpose']): FlowState | null {
    if (!state) return null;
    const s = this.states.get(state);
    this.states.delete(state);
    if (!s || s.expires < this.now() || s.purpose !== purpose || !binding || s.binding !== binding) return null;
    return { binding: s.binding, purpose: s.purpose, origin: s.origin };
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.states) if (v.expires < now) this.states.delete(k);
  }
}
