// The session's stream of records (docs/reference/engine-contract.md): one stream per session, on which every device
// action of the session leaves an input (I8). The acts of the brain write theirs in the act pipeline (act.ts); the
// device calls the session makes itself (a scroll, the pointer moves of a hover probe) write theirs here.
//
// Nothing here reads an instruction or compares screens beyond the hands' own "did the frame change" measurement.
import { type InputId, newRecordId } from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { type DirectCall, directInput, type InputCause, InputRecorder, type Shot } from '../hands/index.js';
import { type RecordLink, RecordSender } from '../transport/records.js';
import type { ControlLink } from './link.js';
import type { ReportStream } from './suspects.js';

export interface SessionInputsDeps {
  jobId: string;
  /** The app instance the session runs on, as control names it. Without one an input cannot say where it was made. */
  appInstance: string | null;
  link: ControlLink;
  viewport: () => { width: number; height: number };
  /** A masked frame of the screen as it is now, kept in memory. */
  look: () => Promise<Shot>;
  store: (shot: Shot) => void;
  mask: (text: string) => string;
  now: () => number;
  log?: (msg: string) => void;
}

/** What the agent said about a device call of its own. */
interface Said {
  instruction: string;
  thought?: string | null;
}

type Call = Pick<DirectCall, 'device' | 'perform' | 'target' | 'value'>;

/** Did the screen change between two frames (the hands' pixel rule)? */
const changed = (a: Buffer, b: Buffer) => classifyChange(pixelDiff(a, b)) !== 'none';

export class SessionInputs {
  /** The session's stream. Null when the session does not know its app instance: it writes no records then. */
  readonly recorder: InputRecorder | null;
  /** Where the session's reports go: the same stream, each at the last input written before it. Null like `recorder`. */
  readonly reports: ReportStream | null;

  constructor(private readonly d: SessionInputsDeps) {
    const app = d.appInstance;
    if (!app) {
      this.recorder = null;
      this.reports = null;
      return;
    }
    // The session's link does not say whether control takes a frame: one that did not throw counts as queued.
    const queue: RecordLink = {
      sendDurable: (type, payload) => {
        d.link.sendDurable(type, payload);
        return 0;
      },
    };
    const sender = new RecordSender(queue, d.jobId, d.log);
    const stream = newRecordId('stream');
    let lastInput: InputId | null = null;
    this.reports = { stream, lastInputId: () => lastInput, send: (r) => void sender.record(r) };
    this.recorder = new InputRecorder({
      stream,
      environment: () => {
        const v = d.viewport();
        return { viewport: { w: v.width, h: v.height }, app_instance: app };
      },
      send: (r) => {
        if (r.type === 'input') lastInput = r.input.id;
        sender.record(r);
      },
      store: d.store,
      changed,
      mask: d.mask,
      ...(d.log ? { log: d.log } : {}),
    });
  }

  /**
   * One device call the session makes itself, as one act with one input. `after`: the caller's look at the screen
   * the call left (a stored frame). Without a stream the call is made and looked at all the same.
   */
  async direct<S extends Shot>(said: Said, cause: InputCause, call: Call, after: () => Promise<S>): Promise<S> {
    if (!this.recorder) {
      await call.perform();
      return after();
    }
    const act = this.recorder.act(said);
    try {
      const before = await this.d.look();
      let seen: S | null = null;
      const look = async () => {
        seen = await after();
        return seen;
      };
      await directInput(act, { ...call, cause, before, look, now: this.d.now, changed });
      return seen ?? (await after());
    } finally {
      act.close();
    }
  }

  /**
   * The pointer moves of one hover probe: away from the app, onto the point, away again. Returns the frames before
   * and during the hover. One act of the agent's own spans the three inputs.
   */
  async hoverProbe(said: string, point: [number, number], port: HoverPort): Promise<{ before: Buffer; during: Buffer }> {
    if (!this.recorder) {
      await port.parkPointer();
      const before = await port.screenshot();
      await port.hoverAt(point);
      const during = await port.screenshot();
      await port.parkPointer();
      return { before, during };
    }
    const act = this.recorder.act({ instruction: `hover probe: ${said}` });
    const move = (perform: () => Promise<void>, before?: Shot, target?: DirectCall['target']) =>
      directInput(act, {
        device: 'Hover',
        perform,
        look: this.d.look,
        ...(before ? { before } : {}),
        ...(target ? { target } : {}),
        now: this.d.now,
        changed,
        cause: { type: 'probe' },
      });
    try {
      const parked = await move(() => port.parkPointer());
      const hovered = await move(() => port.hoverAt(point), parked.after, { point, said });
      await move(() => port.parkPointer(), hovered.after);
      return { before: parked.after.png, during: hovered.after.png };
    } finally {
      act.close();
    }
  }
}

/** The pointer calls a hover probe makes. */
export interface HoverPort {
  screenshot(): Promise<Buffer>;
  hoverAt(point: [number, number]): Promise<void>;
  parkPointer(): Promise<void>;
}
