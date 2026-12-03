// Blob, then frame. A durable frame may name a screenshot by its hash (the frames of an input record, the image of a
// step), and control hands a record on as soon as it has it: a record that arrives before its screenshot names a
// blob control does not have. So a frame goes out only once every blob put before it has had its upload tried, and
// the frames keep the order they were written in.
//
// "Tried" and not "uploaded": while control is unreachable the blobs wait on disk for a later pass, and the frames go
// to the durable outbox instead of waiting in memory, so nothing is lost with a crash. A frame also stops waiting
// after `patienceMs`: a stuck upload never holds back a job's status.
import { errorMessage } from '@roverqa/shared';
import type { DurableType, PayloadOf } from './outbox.js';

/** What the queue needs of the blob uploader. */
export interface BlobUploads {
  /** Resolves when no upload is running: every blob put so far is at control, set aside, or left for a later pass. */
  attempted(): Promise<void>;
}

/** How long a frame waits for the uploads before it, at most. */
export const BLOB_PATIENCE_MS = 10_000;

type Send = <T extends DurableType>(type: T, payload: PayloadOf<T>) => void;

export class FramesAfterBlobs {
  /** Frames written and not sent yet. */
  private waiting = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly blobs: BlobUploads & { readonly uploading: boolean },
    private readonly sendNow: Send,
    private readonly o: { patienceMs?: number; log?: (message: string) => void } = {},
  ) {}

  /** Send a frame after the blobs put before it, and after every frame written before it. */
  send<T extends DurableType>(type: T, payload: PayloadOf<T>): void {
    // Nothing to wait for: the frame goes out at once, as it always did.
    if (this.waiting === 0 && !this.blobs.uploading) {
      this.sendNow(type, payload);
      return;
    }
    this.waiting++;
    const uploads = this.patient(this.blobs.attempted());
    this.tail = this.tail
      .then(() => uploads)
      .then(() => {
        this.waiting--;
        this.sendNow(type, payload);
      })
      .catch((e: unknown) => this.o.log?.(`a ${type} frame could not be sent: ${errorMessage(e)}`));
  }

  /** Resolves when every frame written so far has gone out. */
  settled(): Promise<void> {
    return this.tail;
  }

  private patient(p: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => {
      timer = setTimeout(r, this.o.patienceMs ?? BLOB_PATIENCE_MS);
      timer.unref?.();
    });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }
}
