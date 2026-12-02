// Terminal job statuses for SQL: the same list as the model's (TERMINAL_JOB_STATUSES), so `blocked` is never forgotten.
import { TERMINAL_JOB_STATUSES } from '@roverqa/shared';

/** `('completed', 'failed', 'cancelled', 'blocked')`, for `status IN …` and `status NOT IN …`. */
export const TERMINAL_JOB_SQL = `(${TERMINAL_JOB_STATUSES.map((s) => `'${s}'`).join(', ')})`;
