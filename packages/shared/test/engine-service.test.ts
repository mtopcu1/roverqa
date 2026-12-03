// C8: the engine service envelope. Contract version and negotiation, hello, health, the error shape, the route table
// and its generated OpenAPI document (engine-openapi.json).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildEngineOpenApi,
  ENGINE_API_PREFIX,
  ENGINE_CAPABILITIES,
  ENGINE_CONTRACT_VERSION,
  ENGINE_ROUTES,
  EngineError,
  EngineHealth,
  EngineHello,
  EngineHelloResponse,
  negotiateEngineContract,
  parseStrict,
  SUPPORTED_ENGINE_CONTRACT_VERSIONS,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';

type Obj = Record<string, unknown>;

describe('engine contract version (C8)', () => {
  it('is at 2 and supports what it says', () => {
    expect(ENGINE_CONTRACT_VERSION).toBe(2);
    expect(SUPPORTED_ENGINE_CONTRACT_VERSIONS).toContain(ENGINE_CONTRACT_VERSION);
  });

  it('negotiates the highest version both sides support, or none', () => {
    expect(negotiateEngineContract([1], [1])).toBe(1);
    expect(negotiateEngineContract([1, 2, 3], [2, 3, 4])).toBe(3);
    expect(negotiateEngineContract([3, 1, 2], [2, 1])).toBe(2);
    expect(negotiateEngineContract([1], [2])).toBeNull();
    expect(negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, [1])).toBeNull();
    expect(negotiateEngineContract([], [1])).toBeNull();
  });

  it('hello and its answer: the answer picks a version both support', () => {
    const hello = parseStrict(EngineHello, engineFixture('engine-hello'));
    const answer = parseStrict(EngineHelloResponse, engineFixture('engine-hello-response'));
    expect(negotiateEngineContract(hello.supported_versions, answer.supported_versions)).toBe(answer.contract_version);
    expect(EngineHelloResponse.safeParse({ ...answer, contract_version: 7 }).success).toBe(false);
    expect(EngineHello.safeParse({ ...hello, supported_versions: [] }).success).toBe(false);
  });

  it('an engine with capabilities this build does not know still passes the hello; control reads the known ones', () => {
    const answer = engineFixture('engine-hello-response') as Obj;
    const parsed = EngineHelloResponse.parse({ ...answer, capabilities: ['leads', 'state_snapshots', 'verify_plans'] });
    expect(parsed.capabilities).toEqual(['leads', 'verify_plans']);
    expect(ENGINE_CAPABILITIES).toEqual([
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
    ]);
  });

  it('health has its own states, lenient about unknown keys', () => {
    const h = engineFixture('engine-health') as Obj;
    expect(parseStrict(EngineHealth, h).status).toBe('ok');
    expect(EngineHealth.safeParse({ ...h, later: 1 }).success).toBe(true);
    expect(EngineHealth.safeParse({ ...h, status: 'fine' }).success).toBe(false);
  });

  it('errors look like the control API errors; version_unsupported lists the versions', () => {
    const e = engineFixture('engine-error') as { error: Obj };
    expect(parseStrict(EngineError, e).error.code).toBe('version_unsupported');
    expect(EngineError.safeParse({ error: { ...e.error, supported_versions: undefined } }).success).toBe(false);
    expect(EngineError.safeParse({ error: { code: 'not_found', message: 'no such plan' } }).success).toBe(true);
  });
});

describe('engine routes (C8)', () => {
  it('every route lives under the engine prefix with a unique operation id and no path params', () => {
    const ids = ENGINE_ROUTES.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ENGINE_ROUTES) {
      expect(r.path.startsWith(`${ENGINE_API_PREFIX}/`), r.path).toBe(true);
      const inPath = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      expect(inPath, r.operationId).toEqual([]);
      expect('params' in r, r.operationId).toBe(false);
    }
  });

  it('committed engine-openapi.json is up to date (run `pnpm gen` if this fails)', () => {
    const committed = JSON.parse(readFileSync(fileURLToPath(new URL('../engine-openapi.json', import.meta.url)), 'utf8'));
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildEngineOpenApi())));
  });

  it('the engine document holds only what its routes reach, and every $ref resolves', () => {
    const doc = buildEngineOpenApi() as { components: { schemas: Record<string, unknown> } };
    const names = Object.keys(doc.components.schemas);
    expect(names).toContain('VerifyPlanV2');
    expect(names).not.toContain('VerifyPlan');
    expect(names).toContain('EngineError');
    expect(names).not.toContain('Settings');
    for (const r of new Set(JSON.stringify(doc).match(/"#\/components\/schemas\/[^"]+"/g) ?? [])) {
      const name = r.slice(1, -1).split('/').pop() as string;
      expect(doc.components.schemas[name], name).toBeDefined();
    }
  });
});
