// The engine's unusual-behaviour warnings as the API shows them (listWarnings, warningAction).
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Lead } from '../engine/lead.js';

/**
 * Where a warning is: `open` (shown, not verified), `promoted` (a user filed it: it is a suspect in verification),
 * `dismissed`, or `unmapped` (filed, but control can't place it in a session yet; `note` says why, retried).
 */
export const WARNING_STATUSES = ['open', 'promoted', 'dismissed', 'unmapped'] as const;
export const WarningStatus = named('WarningStatus', z.enum(WARNING_STATUSES));
export type WarningStatus = z.infer<typeof WarningStatus>;

/** An unusual-behaviour warning: the engine saw the app do something other than it usually does. */
export const Warning = named(
  'Warning',
  z.object({
    lead_id: z.string(),
    project_id: id('project'),
    status: WarningStatus,
    /** The finding it became once promoted; null until then. */
    finding_id: id('finding').nullable(),
    note: z.string().nullable(),
    pulled_at: Timestamp,
    /** Expected vs observed, the history counts and the before/after frames. */
    lead: Lead,
  }),
  'An unusual-behaviour warning from the engine, shown until a user files or dismisses it.',
);
export type Warning = z.infer<typeof Warning>;

export const WarningActionRequest = named(
  'WarningActionRequest',
  z.object({
    /** file: promote it and send it into verification. dismiss: hide it; it stays dismissed when pulled again. */
    action: z.enum(['file', 'dismiss']),
  }),
);
export type WarningActionRequest = z.infer<typeof WarningActionRequest>;
export const WarningList = named('WarningList', z.object({ items: z.array(Warning) }));
export type WarningList = z.infer<typeof WarningList>;
