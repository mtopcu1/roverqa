// C8: the engine service envelope (docs/reference/engine-contract.md#service-envelope). An engine is an optional,
// separate HTTP service that control calls; this is how the two agree on a contract version, how control asks whether
// the engine is up, and what an error looks like. Modelled on the agent protocol (PROTOCOL_VERSION, a supported list,
// `reject` with `supported_versions`) and on the control API's error body (ApiError).
import { z } from 'zod';
import { named, Timestamp } from '../common.js';
import { Code, isKnown } from './open.js';

/**
 * The engine contract version this build speaks. Bumped only for a change an older peer can't ignore.
 * - 2: records in (inputs, acts, reports, attempt ends, gaps), leads with a defect key, verdicts, targets and the map
 *   snapshot out (ENGINE_ROUTES_V2, ENGINE_MAP_ROUTES_V2), beside the service routes (hello, health, usage), the views
 *   and the rule settings.
 * Version 1 (action facts in, leads and verification plans out) is retired: its routes and records are gone.
 */
export const ENGINE_CONTRACT_VERSION = 2;
/** The versions this build speaks. A peer that shares none is refused (refuseEngineVersions). */
export const SUPPORTED_ENGINE_CONTRACT_VERSIONS = [2] as const;
/**
 * Hello, health, usage, the views and the rule settings live under this prefix. The number in it is part of the path,
 * not the contract version: these routes did not move when version 2 came.
 */
export const ENGINE_API_PREFIX = '/engine/v1';
/** The routes that came with contract version 2 live under this prefix. */
export const ENGINE_API_PREFIX_V2 = '/engine/v2';
/** Request header carrying the negotiated contract version on every call after hello. */
export const ENGINE_CONTRACT_HEADER = 'x-roverqa-engine-contract';

/** The highest version both lists hold, or null when they share none (control then treats the engine as down). */
export function negotiateEngineContract(ours: readonly number[], theirs: readonly number[]): number | null {
  const common = ours.filter((v) => theirs.includes(v));
  return common.length ? Math.max(...common) : null;
}

/** Whether a connection that negotiated `version` uses the record routes: every agreed version does. Never without a version. */
export function speaksRecords(version: number | null): boolean {
  return version !== null && version >= ENGINE_CONTRACT_VERSION;
}

/**
 * The answer to a peer that lists `theirs` and shares no version with this build: the error body that names the
 * versions it may speak. Null when a version is shared (nothing to refuse).
 */
export function refuseEngineVersions(theirs: readonly number[]): EngineError | null {
  if (negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, theirs) !== null) return null;
  const list = (versions: readonly number[]) => versions.join(', ') || 'none';
  return {
    error: {
      code: 'version_unsupported',
      message: `contract version ${list(theirs)} is not supported; supported: ${list(SUPPORTED_ENGINE_CONTRACT_VERSIONS)}`,
      supported_versions: [...SUPPORTED_ENGINE_CONTRACT_VERSIONS],
    },
  };
}

const Version = z.number().int().positive();

/**
 * What the engine can do. Control uses a feature only when the engine lists it; an engine may list capabilities this
 * build has never heard of (a newer engine), and those are dropped when the answer is read, never a reason to fail
 * the hello.
 * - `leads`: raises leads (GET /leads of version 2).
 * - `map`: serves the map (ENGINE_MAP_ROUTES_V2).
 * - `steering`: serves targets (POST /targets). Only read along with `map`.
 * - `effects`: serves what a session's acts did (GET /sessions/{session_id}/effects).
 * - `elements`: serves the elements of a screen and one element (ENGINE_VIEW_ROUTES). Only read along with `map`.
 * - `revisits`: serves a screen's revisits (ENGINE_VIEW_ROUTES). Only read along with `map`.
 * - `usage`: reports what it spent per project (GET /usage): the CPU time of its perception.
 * - `ruleset`: lists its shipped rules (GET /ruleset), takes a project's ruleset settings (PUT /ruleset/settings) and
 *   tries a user rule on a run (POST /ruleset/test).
 * - `action_facts`, `verify_plans`, `verify_reports`, `warning_dismiss`, `plan_deadline`, `round_status`: named routes
 *   of version 1, which are gone. Nothing in the contract depends on them any more.
 */
export const ENGINE_CAPABILITIES = [
  'action_facts',
  'leads',
  'verify_plans',
  'verify_reports',
  'map',
  'steering',
  'warning_dismiss',
  'plan_deadline',
  'effects',
  'elements',
  'revisits',
  'usage',
  'ruleset',
  'round_status',
] as const;
export const EngineCapability = named('EngineCapability', z.enum(ENGINE_CAPABILITIES));
export type EngineCapability = z.infer<typeof EngineCapability>;

/** Capabilities as the engine lists them: any strings; read as the known ones only. */
const Capabilities = z
  .array(z.string().min(1).max(64))
  .transform((caps) => caps.filter((c): c is EngineCapability => isKnown(ENGINE_CAPABILITIES, c)))
  .meta({ description: `Known: ${ENGINE_CAPABILITIES.join(', ')}. Others are ignored.` });

/** Control → engine, first call (and after the engine restarts): the versions control speaks. */
export const EngineHello = named(
  'EngineHello',
  z.object({
    /** Control's own version, `ENGINE_CONTRACT_VERSION`. */
    contract_version: Version,
    supported_versions: z.array(Version).min(1),
    /** Rover QA release of the control calling. */
    control_version: z.string().min(1),
  }),
);
export type EngineHello = z.infer<typeof EngineHello>;

/** The engine's answer: the version it picked (the highest both support) and what it offers. */
export const EngineHelloResponse = named(
  'EngineHelloResponse',
  z
    .object({
      contract_version: Version,
      supported_versions: z.array(Version).min(1),
      engine_version: z.string().min(1),
      capabilities: Capabilities,
    })
    .refine((r) => r.supported_versions.includes(r.contract_version), {
      message: 'contract_version is one of supported_versions',
      path: ['contract_version'],
    }),
);
export type EngineHelloResponse = z.infer<typeof EngineHelloResponse>;

/**
 * How the engine says it is: `ok`, `degraded` (answers, but slower or with a capability off), `down`. Control adds
 * `disabled` itself when settings turn the engine off: see engineHealthStatus (settings.ts).
 */
export const ENGINE_HEALTH_STATES = ['ok', 'degraded', 'down'] as const;
export const EngineHealthState = named('EngineHealthState', z.enum(ENGINE_HEALTH_STATES));
export type EngineHealthState = z.infer<typeof EngineHealthState>;

/**
 * One part of the engine and how it is, e.g. `perception` (what it reads from frames, on the engine's CPU). Control
 * shows the parts it knows as rows of their own; others are listed on the engine row.
 */
export const EngineHealthComponent = named(
  'EngineHealthComponent',
  z.object({
    name: Code,
    status: EngineHealthState,
    /** One line: what was found. */
    detail: z.string(),
    /** Short numbers, e.g. `120 ms per frame · 4 workers`; null = none. */
    metric: z.string().max(200).nullable().optional(),
  }),
);
export type EngineHealthComponent = z.infer<typeof EngineHealthComponent>;

/** Parts the dashboard shows as rows of their own. */
export const KNOWN_ENGINE_COMPONENTS = ['perception'] as const;

export const EngineHealth = named(
  'EngineHealth',
  z.object({
    status: EngineHealthState,
    contract_version: Version,
    engine_version: z.string().min(1),
    /** One line: what was found. */
    detail: z.string(),
    checked_at: Timestamp,
    /** Its parts, each with its own status. Missing = the engine reports none. */
    components: z.array(EngineHealthComponent).max(50).optional(),
  }),
);
export type EngineHealth = z.infer<typeof EngineHealth>;

export const ENGINE_ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'not_found',
  'conflict',
  'version_unsupported',
  'unavailable',
  'internal',
] as const;

/** Body of every non-2xx engine answer: the control API's error shape, plus the versions on `version_unsupported`. */
export const EngineError = named(
  'EngineError',
  z.object({
    error: z
      .object({
        code: z.enum(ENGINE_ERROR_CODES),
        message: z.string(),
        details: z.unknown().optional(),
        request_id: z.string().optional(),
        /** version_unsupported: the versions the engine speaks. */
        supported_versions: z.array(Version).optional(),
      })
      .refine((e) => e.code !== 'version_unsupported' || (e.supported_versions?.length ?? 0) > 0, {
        message: 'version_unsupported lists the supported versions',
        path: ['supported_versions'],
      }),
  }),
);
export type EngineError = z.infer<typeof EngineError>;
