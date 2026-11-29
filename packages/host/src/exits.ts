// Job containers' exits, from the status that first sees an exited container until control has the exit and the
// container is removed.
//
// "Control has it" means control answered after the frame went out: a pong to a ping sent after the agent.exited
// frame (pongs come back in order, over the same connection). Handing a frame to the socket proves nothing: `ws` drops
// frames silently while the socket is closing, and a half-open connection loses them. An exit control has not
// answered for when the socket closes is sent again on the next connection, and control ignores a repeat.

/** What control is told about an exited job container. */
export interface Exit {
  job_id: string;
  container_id: string;
  exit_code: number | null;
  detail: string | null;
  /** The end of what the container printed, read once when the exit is first seen (null: unreadable). */
  output: string | null;
}

interface Entry extends Exit {
  /** The number of the frame that carried the exit on this connection; null: not sent on it yet. */
  sentSeq: number | null;
  /** `docker rm` failed at least once (logged once; retried every status). */
  removeFailed: boolean;
}

export class ExitLedger {
  private entries = new Map<string, Entry>();
  /** For each ping not answered yet, oldest first: the number of the last frame sent before it. */
  private pings: number[] = [];
  /** Control has read every frame up to this number. */
  private heard = 0;

  has(containerId: string): boolean {
    return this.entries.has(containerId);
  }

  add(e: Exit): void {
    if (!this.entries.has(e.container_id)) this.entries.set(e.container_id, { ...e, sentSeq: null, removeFailed: false });
  }

  /** Exits to send on this connection. */
  unsent(): Exit[] {
    return [...this.entries.values()].filter((e) => e.sentSeq === null).map(({ sentSeq: _s, removeFailed: _r, ...e }) => e);
  }

  /** The exit went out as frame number `seq`. */
  sent(containerId: string, seq: number): void {
    const e = this.entries.get(containerId);
    if (e) e.sentSeq = seq;
  }

  /** Control has this exit or is being sent it: hello and status leave the container out. */
  reported(containerId: string): boolean {
    return (this.entries.get(containerId)?.sentSeq ?? null) !== null;
  }

  /** A ping went out after frame number `seq`. */
  pinged(seq: number): void {
    this.pings.push(seq);
  }

  /** Control answered the oldest ping. True when that confirms an exit, so its container can go now. */
  ponged(): boolean {
    const seq = this.pings.shift();
    if (seq === undefined || seq <= this.heard) return false;
    const before = this.heard;
    this.heard = seq;
    return [...this.entries.values()].some((e) => e.sentSeq !== null && e.sentSeq > before && e.sentSeq <= seq);
  }

  /** The socket closed: its pings go unanswered, and an exit control did not confirm is sent on the next connection. */
  closed(): void {
    this.pings = [];
    for (const e of this.entries.values()) if (e.sentSeq !== null && e.sentSeq > this.heard) e.sentSeq = null;
  }

  /**
   * Remove the containers of the exits control confirmed, and forget those exits. A container Docker can't remove
   * now stays confirmed and is tried again with the next status; `failed` is called the first time only.
   */
  async removeConfirmed(remove: (containerId: string) => Promise<void>, failed: (e: Exit, err: unknown) => void): Promise<void> {
    for (const e of [...this.entries.values()]) {
      if (e.sentSeq === null || e.sentSeq > this.heard) continue;
      try {
        await remove(e.container_id);
        this.entries.delete(e.container_id);
      } catch (err) {
        if (!e.removeFailed) failed(e, err);
        e.removeFailed = true;
      }
    }
  }
}
