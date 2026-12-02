// C8: the engine service envelope (docs/reference/engine-contract.md#service-envelope). An engine is an optional,
// separate HTTP service that control calls; this is how the two agree on a contract version, how control asks whether
// the engine is up, and what an error looks like. Modelled on the agent protocol (PROTOCOL_VERSION, a supported list,
// `reject` with `supported_versions`) and on the control API's error body (ApiError).
import { z } from 'zod';
import { named, Timestamp } from '../common.js';
import { Code, isKnown } from './open.js';

/**
 * The engine contract version this build speaks. Bumped only for a change an older peer can't ignore.
 * - 1: action facts in, leads and verification plans out (ENGINE_ROUTES and the map, view and ruleset routes).
 * - 2: records in (inputs, acts, reports, attempt ends, gaps), leads with a defect key, verdicts, targets and the map
 *   snapshot out (ENGINE_ROUTES_V2, ENGINE_MAP_ROUTES_V2). The routes of version 1 stay beside them until every
 *   peer speaks 2.
 */
export const ENGINE_CONTRACT_VERSION = 2;
/**
 * Both versions are spoken: a peer that knows only 1 still negotiates 1, a peer that knows both gets 2.
 *
 * What agreeing on 2 means while both are supported: the record routes may be called. It does not take the routes of
 * version 1 away. A peer that lists 1 serves every version 1 route in full whatever was agreed, so a caller that
 * lists both and has not moved a call to the record routes yet keeps using the version 1 route for it.
 *
 * So a list that holds a supported version holds every supported version below it (steppedVersions): 2 without 1 is
 * refused in hello, on both sides, until version 1 is retired and leaves this list.
 */
export const SUPPORTED_ENGINE_CONTRACT_VERSIONS = [1, 2] as const;
/** The first contract version with the record routes. */
export const ENGINE_RECORDS_CONTRACT_VERSION = 2;
/** The routes of contract version 1, and hello and health for every version, live under this prefix. */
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

/** Whether a connection that negotiated `version` uses the record routes. Never without a version. */
export function speaksRecords(version: number | null): boolean {
  return version !== null && version >= ENGINE_RECORDS_CONTRACT_VERSION;
}

const Version = z.number().int().positive();

/** Whether a list of versions leaves out no supported version below one it holds (versions this build has never heard of are ignored). */
export function steppedVersions(versions: readonly number[]): boolean {
  const held = SUPPORTED_ENGINE_CONTRACT_VERSIONS.filter((v) => versions.includes(v));
  return SUPPORTED_ENGINE_CONTRACT_VERSIONS.every((v) => versions.includes(v) || held.every((h) => h < v));
}
const stepped = { path: ['supported_versions'], message: 'a supported version is listed without the supported versions below it' };

/**
 * What the engine can do. Control uses a feature only when the engine lists it; an engine may list capabilities this
 * build has never heard of (a newer engine), and those are dropped when the answer is read, never a reason to fail
 * the hello.
 * - `action_facts`: takes action facts (POST /facts).
 * - `leads`: raises leads (GET /leads) and takes promoted warnings (POST /leads/{lead_id}/promote).
 * - `verify_plans`, `verify_reports`: plans verifications and judges them into reports (/plans).
 * - `map`: serves the map (ENGINE_MAP_ROUTES). Without it control keeps its own map.
 * - `steering`: serves the steering feed (POST /map/steering). Only read along with `map`.
 * - `warning_dismiss`: takes dismissed warnings (POST /leads/{lead_id}/dismiss).
 * - `plan_deadline`: sets a plan's `limits.deadline_at` itself when CreatePlanRequest leaves it out.
 * - `effects`: serves what a session's acts did (GET /sessions/{session_id}/effects).
 * - `elements`: serves the elements of a screen and one element (ENGINE_VIEW_ROUTES). Only read along with `map`.
 * - `revisits`: serves a screen's revisits (ENGINE_VIEW_ROUTES). Only read along with `map`.
 * - `usage`: reports what it spent per project (GET /usage): the CPU time of its perception.
 * - `ruleset`: lists its shipped rules (GET /ruleset), takes a project's ruleset settings (PUT /ruleset/settings) and
 *   tries a user rule on a run (POST /ruleset/test).
 * - `round_status`: judges a round in the background: answers `judging` to POST /plans/{plan_id}/rounds when control
 *   sends `accept_judging`, and serves GET /plans/{plan_id}/rounds/{strategy}.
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
  z
    .object({
      /** Control's own version, `ENGINE_CONTRACT_VERSION`. */
      contract_version: Version,
      supported_versions: z.array(Version).min(1),
      /** Rover QA release of the control calling. */
      control_version: z.string().min(1),
    })
    .refine((r) => steppedVersions(r.supported_versions), stepped),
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
    .refine((r) => steppedVersions(r.supported_versions), stepped)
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
