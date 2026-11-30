import type { ApiError } from '@roverqa/shared';

export type ApiErrorCode = ApiError['error']['code'];

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unavailable: 503,
  internal: 500,
};

/** Thrown anywhere in control; the HTTP layer turns it into an ApiError body, the RPC layer into an RpcError. */
export class ControlError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
    /** HTTP status when it isn't the code's usual one (413 body too large, 507 storage full). */
    private readonly httpStatus?: number,
  ) {
    super(message);
  }
  get status(): number {
    return this.httpStatus ?? STATUS[this.code];
  }
  toBody(): ApiError {
    return { error: { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) } };
  }
}

/** A setup mistake that stops control (or one of its CLIs) from starting. The message is the user-facing line, fix included. */
export class StartupError extends Error {}

/** A wrong command-line flag: the CLI prints it with its usage and exits 2. */
export class UsageError extends StartupError {}

export const notFound = (what: string, id: string) => new ControlError('not_found', `${what} ${id} not found`);
export const badRequest = (message: string, details?: unknown) => new ControlError('bad_request', message, details);
export const conflict = (message: string, details?: unknown) => new ControlError('conflict', message, details);
export const payloadTooLarge = (message: string) => new ControlError('bad_request', message, undefined, 413);
