// The last stage of the version step: contract version 1 of the engine service is retired and the records only it
// carried leave the package. Class of behaviour: a contract has one version per build once every caller has moved, a
// peer that is too old is told which versions it may speak instead of being served half a contract, and a record
// nobody sends is not a shape anybody can still parse.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as shared from '../src/index.js';
import {
  AGENT_MESSAGE_TYPES,
  buildEngineOpenApi,
  DURABLE_AGENT_MESSAGES,
  ENGINE_CAPABILITIES,
  ENGINE_CONTRACT_VERSION,
  EngineError,
  EngineHello,
  EngineSettings,
  JobAssignment,
  negotiateEngineContract,
  OPTIONAL_AGENT_FRAMES,
  parseStrict,
  RECORD_AGENT_FRAMES,
  SUPPORTED_ENGINE_CONTRACT_VERSIONS,
  SuspectReport,
} from '../src/index.js';

const exported = Object.keys(shared);
const file = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const source = (path: string) => readFileSync(file(path), 'utf8');

describe('a peer that speaks only version 1 is refused with the supported versions', () => {
  it('this build speaks one version, its own', () => {
    expect([...SUPPORTED_ENGINE_CONTRACT_VERSIONS]).toEqual([ENGINE_CONTRACT_VERSION]);
    expect(ENGINE_CONTRACT_VERSION).toBe(2);
  });

  it('no version is shared with a peer that speaks only version 1, whichever side it is', () => {
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [1])).toBeNull();
    expect(negotiateEngineContract([1], SUPPORTED_ENGINE_CONTRACT_VERSIONS)).toBeNull();
  });

  it('its hello still parses, so it gets an answer it can read: the refusal, with the versions it may speak', () => {
    const hello = parseStrict(EngineHello, { contract_version: 1, supported_versions: [1], control_version: '0.2.0' });
    const refusal = shared.refuseEngineVersions(hello.supported_versions);
    expect(refusal).not.toBeNull();
    const { error } = parseStrict(EngineError, refusal);
    expect(error.code).toBe('version_unsupported');
    expect(error.supported_versions).toEqual([2]);
    expect(error.message).toContain('1');
  });

  it('a peer that speaks this version too is not refused, whatever else it lists', () => {
    expect(shared.refuseEngineVersions([2])).toBeNull();
    expect(shared.refuseEngineVersions([1, 2])).toBeNull();
    expect(shared.refuseEngineVersions([2, 3])).toBeNull();
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [1, 2])).toBe(2);
  });

  it('a version may be listed alone: the rule that tied version 2 to version 1 is gone with version 1', () => {
    expect(exported).not.toContain('steppedVersions');
    expect(EngineHello.safeParse({ contract_version: 2, supported_versions: [2], control_version: '1.0.0' }).success).toBe(true);
  });
});

describe('the routes of version 1 are gone', () => {
  const paths = Object.keys(buildEngineOpenApi().paths ?? {});

  it.each([
    '/engine/v1/facts',
    '/engine/v1/leads',
    '/engine/v1/plans',
    '/engine/v1/plans/{plan_id}/attempts',
    '/engine/v1/plans/{plan_id}/rounds',
    '/engine/v1/plans/{plan_id}/rounds/{strategy}',
    '/engine/v1/plans/{plan_id}/report',
    '/engine/v1/map/observations',
    '/engine/v1/map/snapshot',
    '/engine/v1/map/route',
    '/engine/v1/map/broken-edges',
    '/engine/v1/map/recall',
    '/engine/v1/map/find-screen',
    '/engine/v1/map/coverage',
    '/engine/v1/map/steering',
    '/engine/v1/leads/{lead_id}/promote',
    '/engine/v1/leads/{lead_id}/dismiss',
  ])('%s is not in the engine document', (path) => {
    expect(paths).not.toContain(path);
  });

  it('what is left: the service routes, the record routes, the views and the rule settings', () => {
    expect(paths.sort()).toEqual(
      [
        '/engine/v1/hello',
        '/engine/v1/health',
        '/engine/v1/usage',
        '/engine/v1/sessions/{session_id}/effects',
        '/engine/v1/map/screens/{screen_id}/elements',
        '/engine/v1/map/elements/{element_id}',
        '/engine/v1/map/screens/{screen_id}/revisits',
        '/engine/v1/map/screens/{screen_id}/revisits/{revisit_id}',
        '/engine/v1/ruleset',
        '/engine/v1/ruleset/settings',
        '/engine/v1/ruleset/test',
        '/engine/v2/records',
        '/engine/v2/leads',
        '/engine/v2/leads/{lead_id}/verify',
        '/engine/v2/plans/{plan_id}/verdict',
        '/engine/v2/targets',
        '/engine/v2/map',
      ].sort(),
    );
  });

  it('no capability names a route that is gone', () => {
    expect([...ENGINE_CAPABILITIES]).toEqual(['leads', 'map', 'steering', 'effects', 'elements', 'revisits', 'usage', 'ruleset']);
    const settings = EngineSettings.parse({ enabled: false, url: null, token_ref: null, round_timeout_ms: 300_000 });
    expect(Object.keys(settings)).not.toContain('round_timeout_ms');
  });
});

describe('the records only version 1 carried are not exported', () => {
  it.each([
    // the action fact and its parts
    'ActionFact',
    'FactAction',
    'FactActionStep',
    'FactRole',
    'FACT_ROLES',
    'FactSignal',
    'FACT_SIGNALS',
    'RetryReason',
    'RETRY_REASONS',
    'ActStatus',
    'LocatedTarget',
    'isActFact',
    'factReplayActions',
    'OUTCOME_CLASSES',
    // the routes of version 1 and their bodies
    'ENGINE_MAP_ROUTES',
    'ENGINE_MAX_FACTS_PER_BATCH',
    'IngestFactsRequest',
    'IngestFactsResponse',
    'LeadPage',
    'CreatePlanRequest',
    'RoundEndedRequest',
    'PlanNextStep',
    'RoundStatus',
    'ENGINE_MAX_POLL_AFTER_MS',
    'DEFAULT_ENGINE_ROUND_TIMEOUT_MS',
    'EngineMapState',
    'EngineIdentifyRequest',
    'EngineIdentifyResponse',
    'EngineRouteRequest',
    'EngineRouteResponse',
    'EngineRecallRequest',
    'EngineRecallResponse',
    'EngineFindScreenRequest',
    'EngineFindScreenResponse',
    'EngineCoverageRequest',
    'EngineCoverage',
    'EngineRecorded',
    'STEER_SOURCES',
    'SteerSource',
    'EngineSteeringRequest',
    'EngineSteerItem',
    'EngineSteering',
    'PromoteLeadRequest',
    'DismissLeadRequest',
    // the replay assignment of version 1 and what the agent answered it with
    'VerifyAssignment',
    // the second grouping of leads, and the order and filter control no longer applies
    'leadGroupKey',
    'groupLeads',
    'sortLeadGroups',
    'leadKind',
    'LEAD_KINDS',
    'LeadKind',
    'compareLeadsForVerification',
    'leadGoesToVerification',
  ])('%s', (name) => {
    expect(exported).not.toContain(name);
  });

  it('the file of the action fact is gone, and its fixture with it', () => {
    expect(existsSync(file('src/engine/action-fact.ts'))).toBe(false);
    expect(existsSync(file('fixtures/engine/action-fact.json'))).toBe(false);
  });
});

describe('the agent protocol has lost the frames of the old path', () => {
  it.each(['action.fact', 'verify.attempt'])('%s is not a frame', (type) => {
    expect(AGENT_MESSAGE_TYPES).not.toContain(type);
    expect(DURABLE_AGENT_MESSAGES as readonly string[]).not.toContain(type);
    expect(OPTIONAL_AGENT_FRAMES as readonly string[]).not.toContain(type);
  });

  it('the frames a control must say it takes are the record frames, nothing else', () => {
    expect([...OPTIONAL_AGENT_FRAMES]).toEqual([...RECORD_AGENT_FRAMES]);
  });

  it('a job carries no replay assignment of version 1, and a suspect no lead made up for it', () => {
    expect(Object.keys(JobAssignment.shape)).not.toContain('verify');
    expect(Object.keys(JobAssignment.shape)).toContain('plan');
    expect(Object.keys(SuspectReport.shape)).not.toContain('lead');
  });

  it('the protocol file names no record of the old path', () => {
    expect(source('src/protocol.ts')).not.toMatch(/\b(ActionFact|VerifyAssignment|VerifyAttempt)\b/);
  });
});
