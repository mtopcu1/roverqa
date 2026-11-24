// Steering RPCs (spec §21.2, §21.7, §22). Method names are fixed with control; the shapes come from the shared
// contract. Until control registers them in RPC_METHODS, calls fail like offline and callers degrade.
import {
  ClaimRenewParams,
  ClaimRenewResult,
  SteerPickParams,
  SteerPickResult,
  SteerShortlistParams,
  SteerShortlistResult,
} from '@roverqa/shared';
import { z } from 'zod';
import type { ControlLink } from '../host/link.js';

export type ShortlistResult = z.infer<typeof SteerShortlistResult>;
export type PickResult = z.infer<typeof SteerPickResult>;
export type PickParams = z.input<typeof SteerPickParams>;

/** `memory.vocabulary` (steering contract): map names to reuse in the describe prompt. */
const VocabularyResult = z.object({ areas: z.array(z.string()), overlays: z.array(z.string()) });
export type Vocabulary = z.infer<typeof VocabularyResult>;

// biome-ignore lint/suspicious/noExplicitAny: these methods may not be in RpcMethod yet; results are parsed here.
type LooseRpc = (method: any, params: any) => Promise<unknown>;

export class Steering {
  constructor(private readonly link: ControlLink) {}

  private call<T>(method: string, params: unknown, result: z.ZodType<T>): Promise<T> {
    return (this.link.rpc as unknown as LooseRpc)(method, params).then((r) => result.parse(r));
  }

  shortlist(jobId: string, screenId: string | null, limit = 5): Promise<ShortlistResult> {
    return this.call('steer.shortlist', SteerShortlistParams.parse({ job_id: jobId, screen_id: screenId, limit }), SteerShortlistResult);
  }

  pick(p: PickParams): Promise<PickResult> {
    return this.call('steer.pick', SteerPickParams.parse(p), SteerPickResult);
  }

  renew(claimId: string): Promise<z.infer<typeof ClaimRenewResult>> {
    return this.call('claim.renew', ClaimRenewParams.parse({ claim_id: claimId }), ClaimRenewResult);
  }

  vocabulary(jobId: string): Promise<Vocabulary> {
    return this.call('memory.vocabulary', { job_id: jobId }, VocabularyResult);
  }
}
