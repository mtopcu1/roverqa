// The ruleset routes (docs/reference/engine-contract.md#ruleset-routes): the shipped rules, a project's ruleset
// settings and a trial of a user rule. Apart from the shapes in ruleset.ts, so the API model can use those shapes
// without importing the route definitions (and through them api.ts).
import { z } from 'zod';
import { id } from '../common.js';
import type { EngineRouteDef } from '../route-def.js';
import { EngineRuleset, RulesetSettings, RulesetSettingsAck, RuleTestRequest, RuleTestResult } from './ruleset.js';
import { ENGINE_API_PREFIX } from './service.js';

const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;
const project = id('project');

export const ENGINE_RULESET_ROUTES = [
  {
    method: 'get',
    path: e('/ruleset'),
    operationId: 'engineShippedRules',
    summary: "The shipped rules, for a project's settings",
    tag: 'engine',
    query: z.object({ project_id: project }),
    response: EngineRuleset,
  },
  {
    method: 'put',
    path: e('/ruleset/settings'),
    operationId: 'enginePutRulesetSettings',
    summary: "Replace a project's ruleset settings",
    tag: 'engine',
    body: RulesetSettings,
    response: RulesetSettingsAck,
  },
  {
    method: 'post',
    path: e('/ruleset/test'),
    operationId: 'engineTestRule',
    summary: "Try a user rule on a run's inputs",
    tag: 'engine',
    body: RuleTestRequest,
    response: RuleTestResult,
  },
] as const satisfies readonly EngineRouteDef[];
