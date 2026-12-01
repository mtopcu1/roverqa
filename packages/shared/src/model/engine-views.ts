// The engine's read views as the API serves them to the dashboard (listSessionEffects, listScreenElements,
// listScreenRevisits). Control proxies the engine's view routes (engine/view-routes.ts); `available` is false while no
// engine offers the view (disabled, an older engine, or the engine doesn't serve the map), and the list is then empty.
import { z } from 'zod';
import type { RouteDef } from '../api.js';
import { id, named } from '../common.js';
import { EngineId } from '../engine/open.js';
import { ActEffect, ElementDetail, ElementSummary, Revisit, RevisitSummary } from '../engine/view-routes.js';

/** Why a view is empty: `disabled` (no engine), `not_offered` (the engine doesn't serve it), null when available. */
export const ViewUnavailable = named('ViewUnavailable', z.enum(['disabled', 'not_offered']).nullable());
export type ViewUnavailable = z.infer<typeof ViewUnavailable>;

const view = <T extends z.ZodType>(name: string, item: T, description: string) =>
  named(name, z.object({ available: z.boolean(), unavailable: ViewUnavailable, items: z.array(item) }), description);

export const SessionEffects = view('SessionEffects', ActEffect, "What a session's acts did, in seq order, from the engine.");
export type SessionEffects = z.infer<typeof SessionEffects>;

export const ScreenElements = view('ScreenElements', ElementSummary, 'The elements the engine knows on a screen.');
export type ScreenElements = z.infer<typeof ScreenElements>;

export const ScreenRevisits = view('ScreenRevisits', RevisitSummary, "A screen's revisits, newest first, from the engine.");
export type ScreenRevisits = z.infer<typeof ScreenRevisits>;

// The routes live here, not in api.ts, which spreads them into API_ROUTES. API_PREFIX is spelled out: api.ts imports
// this module, so its constants aren't defined yet when this one runs.
const v1 = (p: string) => `/api/v1${p}`;
const screen = z.object({ screen_id: id('screen') });

export const ENGINE_VIEW_API_ROUTES = [
  {
    method: 'get',
    path: v1('/sessions/{session_id}/effects'),
    operationId: 'listSessionEffects',
    summary: "What the session's acts did on the screen, from the engine (empty, not available, without one)",
    tag: 'runs',
    params: z.object({ session_id: id('session') }),
    response: SessionEffects,
  },
  {
    method: 'get',
    path: v1('/screens/{screen_id}/elements'),
    operationId: 'listScreenElements',
    summary: 'The elements the engine knows on a screen (empty, not available, unless the engine serves the map and elements)',
    tag: 'map',
    params: screen,
    response: ScreenElements,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/elements/{element_id}'),
    operationId: 'getElement',
    summary: 'One element: identity and where each part comes from, uses, similar elements, learned patterns, deviations',
    tag: 'map',
    params: z.object({ project_id: id('project') }).extend({ element_id: EngineId }),
    response: ElementDetail,
  },
  {
    method: 'get',
    path: v1('/screens/{screen_id}/revisits'),
    operationId: 'listScreenRevisits',
    summary: "A screen's revisits, newest first (empty, not available, unless the engine serves the map and revisits)",
    tag: 'map',
    params: screen,
    response: ScreenRevisits,
  },
  {
    method: 'get',
    path: v1('/screens/{screen_id}/revisits/{revisit_id}'),
    operationId: 'getScreenRevisit',
    summary: 'One revisit: the last visit and this one side by side, with what changed and the earlier act that explains it',
    tag: 'map',
    params: screen.extend({ revisit_id: EngineId }),
    response: Revisit,
  },
] as const satisfies readonly RouteDef[];
