// The version step: contract 2 of the engine service stands beside contract 1. Class of behaviour: a peer never loses
// the other side by being older or newer; both pick the highest version they share, and the routes and frames of the
// new version exist beside the old ones.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as records from '../src/engine/records.js';
import * as results from '../src/engine/results.js';
import * as shared from '../src/index.js';
import {
  AGENT_MESSAGE_TYPES,
  AgentMessage,
  AppHealth,
  ASSIGNMENT_REQUEST_FRAME,
  Assignment,
  AssignmentResult,
  ControlMessage,
  controlAccepts,
  DURABLE_AGENT_MESSAGES,
  ENGINE_API_PREFIX,
  ENGINE_API_PREFIX_V2,
  ENGINE_CONTRACT_VERSION,
  ENGINE_MAP_ROUTES,
  ENGINE_MAP_ROUTES_V2,
  ENGINE_RECORDS_CONTRACT_VERSION,
  ENGINE_ROUTES,
  ENGINE_ROUTES_V2,
  ENGINE_RULESET_ROUTES,
  ENGINE_VIEW_ROUTES,
  EngineHello,
  EngineHelloResponse,
  type EngineRouteDef,
  fieldProblems,
  IngestRecordsRequest,
  IngestRecordsResponse,
  infraUnknown,
  JobAssignment,
  known,
  LeadPageV2,
  negotiateEngineContract,
  newRecordId,
  OPTIONAL_AGENT_FRAMES,
  PROTOCOL_VERSION,
  RECORD_AGENT_FRAMES,
  RPC_METHODS,
  RunChecker,
  SUPPORTED_ENGINE_CONTRACT_VERSIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
  speaksRecords,
  steppedVersions,
  Targets,
  TargetsRequest,
  unknown,
  unknownProblems,
  VerdictAnswer,
  VerifyLeadRequest,
} from '../src/index.js';
import * as jobOutcome from '../src/model/job-outcome.js';
import { buildEngineOpenApi } from '../src/openapi.js';

const ok = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success;
const OLD = [1];
const BOTH = [1, 2];

describe('a peer that speaks only the old version still negotiates, and a peer that speaks both gets the new one', () => {
  it('this build speaks both versions, and the new one is its own', () => {
    expect([...SUPPORTED_ENGINE_CONTRACT_VERSIONS]).toEqual(BOTH);
    expect(ENGINE_CONTRACT_VERSION).toBe(2);
    expect(ENGINE_RECORDS_CONTRACT_VERSION).toBe(2);
  });

  it('with a peer that speaks only the old version, both sides land on the old one', () => {
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, OLD)).toBe(1);
    expect(negotiateEngineContract(OLD, SUPPORTED_ENGINE_CONTRACT_VERSIONS)).toBe(1);
  });

  it('with a peer that speaks both, both sides land on the new one', () => {
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, BOTH)).toBe(2);
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [2, 3])).toBe(2);
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [2])).toBe(2);
  });

  it('while both are supported, the new version is never listed without the old one, on either side of hello', () => {
    expect(steppedVersions([1])).toBe(true);
    expect(steppedVersions([1, 2])).toBe(true);
    expect(steppedVersions([2])).toBe(false);
    expect(steppedVersions([2, 3])).toBe(false);
    expect(steppedVersions([1, 2, 3])).toBe(true);
    expect(steppedVersions([3, 4])).toBe(true);
    const answer = { engine_version: '1.0.0', capabilities: [] };
    expect(ok(EngineHelloResponse, { ...answer, contract_version: 2, supported_versions: [1, 2] })).toBe(true);
    expect(ok(EngineHelloResponse, { ...answer, contract_version: 1, supported_versions: [1] })).toBe(true);
    expect(ok(EngineHelloResponse, { ...answer, contract_version: 2, supported_versions: [2] })).toBe(false);
    expect(ok(EngineHello, { control_version: '1.0.0', contract_version: 2, supported_versions: [1, 2] })).toBe(true);
    expect(ok(EngineHello, { control_version: '1.0.0', contract_version: 2, supported_versions: [2] })).toBe(false);
  });

  it('a peer that shares no version gets none', () => {
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [3])).toBeNull();
  });

  it('the hello of an old control and the answer of an old engine still parse', () => {
    const hello = { contract_version: 1, supported_versions: OLD, control_version: '0.2.0' };
    const answer = { contract_version: 1, supported_versions: OLD, engine_version: '0.2.0', capabilities: ['leads'] };
    expect(ok(EngineHello, hello)).toBe(true);
    expect(ok(EngineHelloResponse, answer)).toBe(true);
    expect(ok(EngineHelloResponse, { ...answer, contract_version: 2, supported_versions: BOTH })).toBe(true);
    expect(ok(EngineHelloResponse, { ...answer, contract_version: 2 })).toBe(false);
  });

  it('records are spoken from the new version on, and never on a connection that has no version', () => {
    expect(speaksRecords(2)).toBe(true);
    expect(speaksRecords(3)).toBe(true);
    expect(speaksRecords(1)).toBe(false);
    expect(speaksRecords(null)).toBe(false);
  });
});

const v2Routes: readonly EngineRouteDef[] = [...ENGINE_ROUTES_V2, ...ENGINE_MAP_ROUTES_V2];
const v1Routes: readonly EngineRouteDef[] = [...ENGINE_ROUTES, ...ENGINE_MAP_ROUTES, ...ENGINE_VIEW_ROUTES, ...ENGINE_RULESET_ROUTES];
const route = (operationId: string) => {
  const found = v2Routes.find((r) => r.operationId === operationId);
  if (!found) throw new Error(`no route ${operationId}`);
  return found;
};

describe('the routes of the new version stand beside the old ones', () => {
  it('they are: ingest records, leads, verify a lead, the verdict of a plan, targets, the map', () => {
    expect(v2Routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'post /engine/v2/records',
      'get /engine/v2/leads',
      'post /engine/v2/leads/{lead_id}/verify',
      'get /engine/v2/plans/{plan_id}/verdict',
      'post /engine/v2/targets',
      'get /engine/v2/map',
    ]);
  });

  it('they have their own prefix and ids, and no old route is gone', () => {
    const old = new Set(v1Routes.map((r) => r.operationId));
    for (const r of v2Routes) {
      expect(r.path.startsWith(`${ENGINE_API_PREFIX_V2}/`), r.path).toBe(true);
      expect(old.has(r.operationId), r.operationId).toBe(false);
      const inPath = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      expect(Object.keys(r.params?.shape ?? {}).sort(), r.operationId).toEqual(inPath.sort());
    }
    expect(new Set(v2Routes.map((r) => r.operationId)).size).toBe(v2Routes.length);
    for (const id of ['engineHello', 'engineHealth', 'engineIngestFacts', 'engineListLeads', 'engineCreatePlan', 'engineUsage'])
      expect(old.has(id), id).toBe(true);
    for (const r of v1Routes) expect(r.path.startsWith(`${ENGINE_API_PREFIX}/`), r.path).toBe(true);
  });

  it('both versions are in the engine OpenAPI document', () => {
    const doc = JSON.stringify(buildEngineOpenApi());
    for (const r of [...v1Routes, ...v2Routes]) expect(doc.includes(`"operationId":"${r.operationId}"`), r.operationId).toBe(true);
  });
});

const stream = newRecordId('stream');
const frame = (n: number) => n.toString(16).padStart(64, '0');
const input = (seq: number) => ({
  id: newRecordId('input'),
  stream,
  seq,
  act_id: newRecordId('act'),
  kind: 'press',
  target: { element_id: known('el:1', 0.9, 'assignment') },
  frames: { before: frame(seq), after: frame(seq + 1) },
  reaction: { first: { type: 'at_most', ms: 300 }, settled: { type: 'none_within', ms: 2000 } },
  cause: { type: 'brain' },
  environment: { viewport: { w: 1280, h: 720 }, app_instance: 'net:http://app.test:3000' },
  acted_at: '2026-12-01T10:00:00.000Z',
});
const health = {
  app_instance: 'net:http://app.test:3000',
  check: 'reachable',
  result: known('healthy', 1, 'host'),
  at: '2026-12-01T10:00:00.000Z',
  reporter: 'host',
};
const attemptEnd = { attempt_id: 'att_1', plan_id: 'plan_1', stream, steps: [], ended: { type: 'completed' }, measurements: [] };
const assignment = {
  id: newRecordId('assignment'),
  job_id: 'job_0001',
  target: {
    id: 't:1',
    screen_id: 'scr:settings',
    state_id: 'st:settings:plain',
    element: { element_id: known('el:save', 0.9, 'match') },
    label: 'Save',
    why: { type: 'untried' },
  },
};
const item = (seq: number, over: Record<string, unknown> = {}) => ({
  project_id: 'prj_0001',
  run_id: 'run_0001',
  job_id: 'job_0001',
  app_health: health,
  record_no: seq,
  record: { type: 'input', input: input(seq) },
  ...over,
});

describe('ingest takes an ordered batch of records, each with its project, job and the health of its app', () => {
  it('a batch in order is taken', () => {
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1)] })).toBe(true);
    expect(ok(IngestRecordsRequest, { records: [] })).toBe(false);
  });

  it('a record without its project, its job or the health of its app is refused; a job without a run is fine', () => {
    for (const key of ['project_id', 'job_id', 'app_health', 'record_no', 'record'])
      expect(ok(IngestRecordsRequest, { records: [item(0, { [key]: undefined })] }), key).toBe(false);
    expect(ok(IngestRecordsRequest, { records: [item(0, { run_id: undefined })] })).toBe(true);
    expect(ok(IngestRecordsRequest, { records: [item(0, { run_id: null })] })).toBe(false);
  });

  it('a batch whose own order is broken is refused before it is sent', () => {
    expect(ok(IngestRecordsRequest, { records: [item(1), item(0)] })).toBe(false);
    expect(ok(IngestRecordsRequest, { records: [item(4), item(6)] })).toBe(false);
    const gap = item(5, { record: { type: 'gap', gap: { stream, after_seq: 4, reason: 'gap_in_stream' } } });
    expect(ok(IngestRecordsRequest, { records: [item(4), gap, item(6)] })).toBe(true);
    // a batch may start anywhere: what came before it is the receiver's to know
    expect(ok(IngestRecordsRequest, { records: [item(7), item(8)] })).toBe(true);
  });

  it('a record is the same record by its stream and its number, so no record can be skipped by mistake', () => {
    // the number counts up by one inside a batch
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1, { record_no: 3 })] })).toBe(false);
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1, { record_no: 0 })] })).toBe(false);
    // two inputs with one id would be thinned to one by a receiver that looks at ids
    const first = input(0);
    const one = item(0, { record: { type: 'input', input: first } });
    const twin = item(1, { record: { type: 'input', input: { ...input(1), id: first.id } } });
    expect(ok(IngestRecordsRequest, { records: [one, twin] })).toBe(false);
    // records without an id of their own are told apart by their number
    const rejected = (no: number) =>
      item(no, { record: { type: 'rejected', rejected: { stream, kind: 'input', reason: 'seq is missing', raw: { a: 1 } } } });
    expect(IngestRecordsRequest.safeParse({ records: [item(0), rejected(1), rejected(2)] }).error?.issues).toBeUndefined();
    expect(ok(IngestRecordsRequest, { records: [item(0), rejected(1), rejected(1)] })).toBe(false);
  });

  it('a stream has one owner and one end', () => {
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1, { job_id: 'job_0002' })] })).toBe(false);
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1, { project_id: 'prj_0002' })] })).toBe(false);
    expect(ok(IngestRecordsRequest, { records: [item(0), item(1, { run_id: undefined })] })).toBe(false);
    const end = (no: number) => item(no, { record: { type: 'attempt_end', attempt_end: attemptEnd } });
    expect(IngestRecordsRequest.safeParse({ records: [item(0), end(1)] }).error?.issues).toBeUndefined();
    expect(ok(IngestRecordsRequest, { records: [item(0), end(1), end(2)] })).toBe(false);
  });

  it('a health that could not be checked travels as unknown', () => {
    const unchecked = { ...health, result: infraUnknown({ service: 'host', kind: 'timeout' }) };
    expect(unknownProblems(IngestRecordsRequest, { records: [item(0)] })).toEqual([]);
    expect(IngestRecordsRequest.parse({ records: [item(0, { app_health: unchecked })] }).records[0]?.app_health.result).toEqual(
      unchecked.result,
    );
  });

  it('the answer counts what was new and may say, per stream, whether the start screen was recognised', () => {
    const answer = { accepted: 2, duplicates: 0, start_screens: [{ stream, start_screen: known('recognised', 0.9, 'match') }] };
    expect(ok(IngestRecordsResponse, answer)).toBe(true);
    expect(ok(IngestRecordsResponse, { ...answer, start_screens: [{ stream, start_screen: unknown('not_read') }] })).toBe(true);
    expect(ok(IngestRecordsResponse, { ...answer, start_screens: [{ stream, start_screen: known('unrecognised', 0.9, 'match') }] })).toBe(
      true,
    );
    expect(ok(IngestRecordsResponse, { ...answer, start_screens: [{ stream, start_screen: 'recognised' }] })).toBe(false);
    expect(ok(IngestRecordsResponse, { ...answer, start_screens: [{ stream, start_screen: known('maybe', 0.9, 'match') }] })).toBe(false);
    expect(ok(IngestRecordsResponse, { accepted: 2, duplicates: 0, start_screens: [] })).toBe(true);
  });
});

describe('leads, verifying a lead, targets and the map', () => {
  it('leads come in pages by cursor; the last page has no cursor', () => {
    const query = ENGINE_ROUTES_V2.find((r) => r.operationId === 'engineListLeadsV2')?.query;
    for (const limit of ['1', '99', '500']) expect(query?.safeParse({ project_id: 'prj_0001', limit }).success, limit).toBe(true);
    for (const limit of ['0', '501', '1000', '', 'ten', '1.5'])
      expect(query?.safeParse({ project_id: 'prj_0001', limit }).success, limit).toBe(false);
    expect(query?.parse({ project_id: 'prj_0001' })).toEqual({ project_id: 'prj_0001' });
    expect(ok(LeadPageV2, { items: [] })).toBe(true);
    expect(ok(LeadPageV2, { items: [], next_cursor: 'c:2' })).toBe(true);
    expect(ok(LeadPageV2, { items: [], next_cursor: null })).toBe(false);
    expect(route('engineListLeadsV2').query?.safeParse({ project_id: 'prj_0001' }).success).toBe(true);
  });

  it('verifying a lead answers a plan; the verdict of the plan is known once the attempts are in', () => {
    expect(ok(VerifyLeadRequest, { project_id: 'prj_0001' })).toBe(true);
    expect(route('engineVerifyLead').status).toBe(201);
    const verdict = { lead_id: 'lead:1', verdict: { type: 'could_not_check', reason: unknown('diverged') }, attempts: [] };
    expect(ok(VerdictAnswer, known(verdict, 1, 'checker'))).toBe(true);
    expect(ok(VerdictAnswer, unknown('evidence_missing'))).toBe(true);
    expect(ok(VerdictAnswer, verdict)).toBe(false);
  });

  it('targets are asked for a job, with a limit and maybe a home area', () => {
    expect(ok(TargetsRequest, { project_id: 'prj_0001', job_id: 'job_0001', limit: 5 })).toBe(true);
    expect(ok(TargetsRequest, { project_id: 'prj_0001', job_id: 'job_0001', home_area: 'Settings', limit: 5 })).toBe(true);
    expect(ok(TargetsRequest, { project_id: 'prj_0001', job_id: 'job_0001' })).toBe(false);
    expect(ok(TargetsRequest, { project_id: 'prj_0001', job_id: 'job_0001', limit: 0 })).toBe(false);
    expect(route('engineTargets').response).toBe(Targets);
    expect(ok(Targets, known([], 1, 'coverage'))).toBe(true);
    expect(ok(Targets, [])).toBe(false);
  });
});

describe('the agent protocol gains the records, beside the old frames', () => {
  const envelope = { v: PROTOCOL_VERSION, id: 'msg_0001', ts: '2026-12-01T10:00:00.000Z', seq: 1 };
  const frames = {
    'stream.record': { job_id: 'job_0001', record: { type: 'input', input: input(0) } },
    'assignment.result': {
      job_id: 'job_0001',
      result: { assignment_id: newRecordId('assignment'), result: { type: 'skipped', reason_code: 'no_route' } },
    },
    'app.health': { job_id: 'job_0001', health: { ...health, reporter: 'agent', check: 'start_screen' } },
    'job.outcome': { job_id: 'job_0001', outcome: { type: 'blocked', reason: unknown('app_unhealthy') } },
  };

  it('the protocol version does not change: the new frames are optional ones', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect([...SUPPORTED_PROTOCOL_VERSIONS]).toEqual([1]);
    expect([...RECORD_AGENT_FRAMES]).toEqual(Object.keys(frames));
    for (const type of RECORD_AGENT_FRAMES) {
      expect(AGENT_MESSAGE_TYPES).toContain(type);
      expect(OPTIONAL_AGENT_FRAMES).toContain(type);
    }
  });

  it.each(Object.entries(frames))('%s is a durable frame with its record', (type, payload) => {
    const sent = { ...envelope, type, payload };
    expect(AgentMessage.safeParse(sent).error?.issues).toBeUndefined();
    expect(ok(AgentMessage, { ...sent, seq: undefined })).toBe(false);
    expect(ok(AgentMessage, { ...sent, payload: {} })).toBe(false);
  });

  it('an agent sends a record frame only to a control that says it takes it', () => {
    for (const type of RECORD_AGENT_FRAMES) {
      expect(controlAccepts(type, undefined)).toBe(false);
      expect(controlAccepts(type, ['action.fact'])).toBe(false);
      expect(controlAccepts(type, [type])).toBe(true);
    }
    expect(controlAccepts('step', undefined)).toBe(true);
  });

  it('a control that only lists the frames it has always taken does not take the record frames', () => {
    for (const type of RECORD_AGENT_FRAMES) expect(controlAccepts(type, [...DURABLE_AGENT_MESSAGES])).toBe(false);
  });

  it('the next assignment is asked for in a frame of its own and answered under the same request id', () => {
    const ask = { v: PROTOCOL_VERSION, id: 'msg_0002', ts: envelope.ts, type: ASSIGNMENT_REQUEST_FRAME };
    expect(AgentMessage.safeParse({ ...ask, payload: { request_id: 'r1', job_id: 'job_0001' } }).error?.issues).toBeUndefined();
    expect(ok(AgentMessage, { ...ask, payload: { job_id: 'job_0001' } })).toBe(false);
    const offer = { v: PROTOCOL_VERSION, id: 'msg_0003', ts: envelope.ts, type: 'assignment.offer' };
    const none = { request_id: 'r1', job_id: 'job_0001' };
    expect(ControlMessage.safeParse({ ...offer, payload: none }).error?.issues).toBeUndefined();
    expect(ControlMessage.safeParse({ ...offer, payload: { ...none, assignment } }).error?.issues).toBeUndefined();
    expect(ok(ControlMessage, { ...offer, payload: { ...none, assignment: null } })).toBe(false);
    expect(ok(ControlMessage, { ...offer, payload: { job_id: 'job_0001' } })).toBe(false);
  });

  it('an agent asks only a control that says it answers, and the old way of asking stays', () => {
    expect(controlAccepts(ASSIGNMENT_REQUEST_FRAME, undefined)).toBe(false);
    expect(controlAccepts(ASSIGNMENT_REQUEST_FRAME, [...DURABLE_AGENT_MESSAGES])).toBe(false);
    expect(controlAccepts(ASSIGNMENT_REQUEST_FRAME, [ASSIGNMENT_REQUEST_FRAME])).toBe(true);
    expect(Object.keys(RPC_METHODS)).toEqual(expect.arrayContaining(['steer.assign', 'steer.skip']));
  });

  it('a replay job may carry the plan of the new version, beside the old one', () => {
    expect(Object.keys(JobAssignment.shape)).toEqual(expect.arrayContaining(['verify', 'plan']));
    expect(JobAssignment.shape.plan.safeParse(undefined).success).toBe(true);
    expect(JobAssignment.shape.plan.safeParse(null).success).toBe(false);
  });
});

describe('every body of the new version keeps the rules of unknown (I1, I2)', () => {
  const bodies = v2Routes.flatMap((r) =>
    [r.body, r.response, 'query' in r ? r.query : undefined, 'params' in r ? r.params : undefined].flatMap((s) =>
      s ? [[`${r.operationId}`, s] as const] : [],
    ),
  );

  it.each(bodies)('%s has no nullable, defaulted or untyped field', (_, schema) => {
    expect(fieldProblems(schema, { opaque: ['records[].record.rejected.raw'] })).toEqual([]);
  });

  it.each([...RECORD_AGENT_FRAMES])('the payload of %s has no nullable, defaulted or untyped field', (type) => {
    const option = AgentMessage.options.find((o) => o.shape.type.value === type);
    expect(option).toBeDefined();
    if (option) expect(fieldProblems(option.shape.payload, { opaque: ['record.rejected.raw'] })).toEqual([]);
  });

  it('the frames that hand out assignments have no nullable, defaulted or untyped field', () => {
    const ask = AgentMessage.options.find((o) => o.shape.type.value === ASSIGNMENT_REQUEST_FRAME);
    const offer = ControlMessage.options.find((o) => o.shape.type.value === 'assignment.offer');
    expect(ask && fieldProblems(ask.shape.payload)).toEqual([]);
    expect(offer && fieldProblems(offer.shape.payload)).toEqual([]);
  });
});

describe('every record of the new version has its contract tests (A15)', () => {
  const modules = { records, results, jobOutcome };
  const schemas = Object.entries(modules).flatMap(([file, mod]) =>
    Object.entries(mod).flatMap(([name, value]) => (value instanceof z.ZodType ? [[`${file}.${name}`, value] as const] : [])),
  );
  const more = [
    ['steering.Assignment', Assignment],
    ['steering.AssignmentResult', AssignmentResult],
    ['app-health.AppHealth', AppHealth],
    ['runs.RunChecker', RunChecker],
  ] as const;

  it('the list is the records the contract names, and none is missing', () => {
    const names = schemas.map(([name]) => name.split('.')[1]);
    for (const name of ['Input', 'Act', 'Gap', 'Rejected', 'Measurement', 'Report', 'AttemptEnd', 'StreamRecord', 'InputReaction'])
      expect(names, name).toContain(name);
    for (const name of [
      'ElementRefV2',
      'Judgement',
      'DefectKey',
      'LeadV2',
      'Verdict',
      'Target',
      'Targets',
      'VerifyPlanV2',
      'MapSnapshotV2',
      'JobOutcome',
    ])
      expect(names, name).toContain(name);
  });

  it.each([...schemas, ...more])('%s has no nullable, defaulted or untyped field (I1, I2)', (_, schema) => {
    expect(fieldProblems(schema, { opaque: ['raw', 'rejected.raw'] })).toEqual([]);
  });

  it('every one of them is exported from the package', () => {
    const exported = new Set<unknown>(Object.values(shared));
    for (const [name, schema] of [...schemas, ...more]) expect(exported.has(schema), name).toBe(true);
  });

  it('the functions for the rules a schema cannot hold are exported; their own tests are in the files of the records (I3 to I7, I11)', () => {
    expect(typeof shared.checkStreams).toBe('function');
    expect(typeof shared.streamProblems).toBe('function');
    expect(typeof shared.reactionFrom).toBe('function');
    expect(typeof shared.measuredReaction).toBe('function');
    expect(typeof shared.keyProblems).toBe('function');
    expect(typeof shared.unknownProblems).toBe('function');
    expect(typeof shared.keepsFirstCause).toBe('function');
    expect(typeof shared.branchesOnDetail).toBe('function');
  });
});
