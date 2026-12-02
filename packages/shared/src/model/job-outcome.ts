// How a job ended (docs/reference/engine-contract.md). One of five ends, each with what it needs. A job that could not
// go on is `blocked` with a reason from the shared list of unknown reasons, so it is never read as a finished
// exploration, as a broken path, or as a failure of the job itself.
import { z } from 'zod';
import { named } from '../common.js';
import { Unknown } from './known.js';

const Said = z.string().min(1).max(4000);
const never = (error: string) => z.never({ error }).optional();

/**
 * - `completed`: the job did what it was started for.
 * - `blocked`: it could not go on, and `reason` says why (a service failed, the app was unhealthy).
 * - `gave_up`: the agent stopped by its own decision, in its words.
 * - `failed`: the job itself broke (the process, the container), with the error.
 * - `cancelled`: a person or control stopped it.
 */
export const JobOutcome = named(
  'JobOutcome',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('completed') }),
    z.object({ type: z.literal('blocked'), reason: Unknown, error: never('a blocked job has a reason, not an error') }),
    z.object({ type: z.literal('gave_up'), said: Said }),
    z.object({ type: z.literal('failed'), error: Said, reason: never('a failed job has an error; a job with a reason is blocked') }),
    z.object({ type: z.literal('cancelled') }),
  ]),
);
export type JobOutcome = z.infer<typeof JobOutcome>;
