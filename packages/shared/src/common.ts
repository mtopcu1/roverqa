// Building blocks shared by every other schema file: ids, timestamps, blob/image refs, geometry, token counts.
import { z } from 'zod';

/**
 * Registry of named schemas. Everything registered here becomes a `components.schemas` entry in openapi.json
 * and a `$ref` target wherever it is reused.
 */
export const registry = z.registry<{ id: string; description?: string }>();

/** Register a schema under a stable name (used for OpenAPI components) and return it unchanged. */
export function named<T extends z.ZodType>(id: string, schema: T, description?: string): T {
  registry.add(schema, description ? { id, description } : { id });
  return schema;
}

/**
 * Entity id prefixes. Ids are opaque strings `<prefix>_<suffix>`; control generates the suffix (ULID in practice).
 * The prefix makes ids self-describing in logs and catches mixed-up references in tests.
 */
export const ID_PREFIX = {
  project: 'prj',
  agent: 'agt',
  run: 'run',
  job: 'job',
  session: 'ses',
  step: 'stp',
  observation: 'obs',
  screen: 'scr',
  transition: 'trn',
  flow: 'flw',
  correction: 'cor',
  uncertainPair: 'unc',
  finding: 'fnd',
  claim: 'clm',
  usage: 'usg',
  limitSample: 'lim',
  persona: 'per',
  visionEndpoint: 'vep',
  apiToken: 'tok',
  derivation: 'drv',
  reproAttempt: 'rep',
  hypothesis: 'hyp',
  elementOutcome: 'elo',
  shortlist: 'shl',
  pick: 'pck',
  host: 'hst',
} as const;
export type IdKind = keyof typeof ID_PREFIX;

const idSchemas = new Map<IdKind, z.ZodString>();
/** Schema for an id of the given entity kind, e.g. `id('screen')` accepts `scr_01JD...`. */
export function id<K extends IdKind>(kind: K): z.ZodString {
  let s = idSchemas.get(kind);
  if (!s) {
    s = z.string().regex(new RegExp(`^${ID_PREFIX[kind]}_[0-9A-Za-z]{4,40}$`), `expected a ${kind} id (${ID_PREFIX[kind]}_...)`);
    idSchemas.set(kind, s);
  }
  return s;
}

/** ISO-8601 UTC timestamp, e.g. `2026-11-24T13:43:00.000Z`. */
export const Timestamp = named('Timestamp', z.iso.datetime({ offset: false }), 'ISO-8601 UTC timestamp');
export type Timestamp = z.infer<typeof Timestamp>;

/** Lowercase hex SHA-256 of a blob's bytes. Blobs (screenshots, crops, trace diffs) are content-addressed. */
export const Sha256 = named('Sha256', z.string().regex(/^[0-9a-f]{64}$/), 'Lowercase hex SHA-256 of the blob bytes');
export type Sha256 = z.infer<typeof Sha256>;

export const Rect = named(
  'Rect',
  z.object({
    left: z.number().int(),
    top: z.number().int(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
  }),
  'Pixel rectangle in screenshot coordinates (device scale 1)',
);
export type Rect = z.infer<typeof Rect>;

export const Point = named('Point', z.tuple([z.number().int(), z.number().int()]), '[x, y] in screenshot pixels');
export type Point = z.infer<typeof Point>;

/**
 * Reference to an image stored in control's blob store (`GET /api/v1/blobs/{sha256}`).
 * Images are uploaded by the agent over HTTPS (`PUT /api/v1/agent/blobs/{sha256}`), never over the WebSocket,
 * and never reach the brain.
 */
export const ImageRef = named(
  'ImageRef',
  z.object({
    sha256: Sha256,
    mime: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** Set when this image is a crop of a larger screenshot (finding checks, dialog descriptions). */
    crop_of: z.object({ sha256: Sha256, rect: Rect }).optional(),
    /** Credential fields were masked before storage (spec §10). */
    masked: z.boolean().default(false),
  }),
  'Content-addressed image in the blob store',
);
export type ImageRef = z.infer<typeof ImageRef>;

/** Non-image blob (trace diff JSON, Midscene replay YAML, raw stream logs). */
export const BlobRef = named(
  'BlobRef',
  z.object({
    sha256: Sha256,
    mime: z.string().min(1),
    bytes: z.number().int().nonnegative(),
  }),
);
export type BlobRef = z.infer<typeof BlobRef>;

/** Token counts for one model call or an aggregate of calls. */
export const TokenUsage = named(
  'TokenUsage',
  z.object({
    input: z.number().int().nonnegative().default(0),
    output: z.number().int().nonnegative().default(0),
    cache_read: z.number().int().nonnegative().default(0),
    cache_write: z.number().int().nonnegative().default(0),
    calls: z.number().int().nonnegative().default(1),
  }),
);
export type TokenUsage = z.infer<typeof TokenUsage>;

/**
 * Credential reference as it appears in instructions, typed text, traces and evidence: `{{cred:name}}`.
 * Values are substituted by the agent's MCP server at typing time and never stored (spec §10).
 */
export const CRED_REF_PATTERN = /\{\{cred:([a-z0-9][a-z0-9_.-]{0,63})\}\}/g;
export const CredentialName = named('CredentialName', z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/));
export type CredentialName = z.infer<typeof CredentialName>;

/**
 * Reference to a secret that lives outside config files. `env:NAME` reads an environment variable on the machine
 * that needs it; `secret:name` is an entry in control's encrypted secret store (set from the dashboard).
 */
export const SecretRef = named(
  'SecretRef',
  z.string().regex(/^(env:[A-Z_][A-Z0-9_]*|secret:[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/),
  'Pointer to a secret (env:NAME or secret:NAME). Secret values never appear in config.',
);
export type SecretRef = z.infer<typeof SecretRef>;

/** Name of an entry in control's secret store, as used in `secret:NAME` refs (e.g. `GITHUB_TOKEN`, `vision-key`). */
export const SecretName = named('SecretName', z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/));
export type SecretName = z.infer<typeof SecretName>;

export const Viewport = named(
  'Viewport',
  z.object({
    width: z.number().int().min(320).max(3840).default(1280),
    height: z.number().int().min(240).max(2160).default(720),
    /** Keep at 1 so the app renders natively at the screenshot size and nothing is downscaled. */
    device_scale_factor: z.number().positive().max(4).default(1),
  }),
  'Screen size the app renders at. Default 1280x720 at scale 1 (spec §20).',
);
export type Viewport = z.infer<typeof Viewport>;
export const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 720, device_scale_factor: 1 };

/** Approximate vision image tokens for a viewport: (w/32)*(h/32). 1280x720 ≈ 900. */
export function approxImageTokens(v: Pick<Viewport, 'width' | 'height'>): number {
  return Math.round((v.width / 32) * (v.height / 32));
}

export const Pagination = named(
  'Pagination',
  z.object({
    /** Opaque cursor for the next page, null at the end. */
    next_cursor: z.string().nullable(),
    total: z.number().int().nonnegative().optional(),
  }),
);
export type Pagination = z.infer<typeof Pagination>;

/** Why control (or a host hub) refused a socket's handshake; the same codes on the agent and the host socket. */
export const RejectCode = z.enum(['bad_token', 'version_unsupported', 'revoked', 'protocol_error']);
export type RejectCode = z.infer<typeof RejectCode>;

/** Log levels of the `log` frames agents and hosts send. */
export const LogLevel = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevel>;
