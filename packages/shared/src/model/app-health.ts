// Target-app health, checked where the agents run (docs/reference/hosts.md#app-health). Control can't always reach the
// app: it often runs next to the agents, or inside the agent image. So control hands every supervisor the apps to
// watch (`apps.watch`), each supervisor checks them from its agent network on an interval and at job start, and
// publishes what it found (`apps.health`). Agents add a failed app reach at job start as a typed infrastructure error
// (`InfraError` with service `app`). Control's own probe is only the fallback while no host has reported.
import { z } from 'zod';
import { appInstanceKey } from '../app-key.js';
import { named, Timestamp } from '../common.js';
import { AppInstanceId } from '../ids.js';
import { Known } from './known.js';

/** How often a supervisor checks every app it watches (control may ask for another interval in `apps.watch`). */
export const APP_HEALTH_INTERVAL_MS = 60_000;
/** Bounds of `apps.watch.interval_ms`. */
export const APP_HEALTH_MIN_INTERVAL_MS = 10_000;
export const APP_HEALTH_MAX_INTERVAL_MS = 600_000;
/** One app check gives up after this long (connect and the response headers). */
export const APP_HEALTH_TIMEOUT_MS = 5_000;
/** A host's report older than this many intervals no longer counts: the host stopped checking (offline, removed). */
export const APP_HEALTH_STALE_INTERVALS = 3;
/** Longest reason text in a report. */
export const APP_HEALTH_REASON_MAX = 300;
/** The `host.hello` feature a supervisor lists when it understands `apps.watch` and `apps.check`. */
export const HOST_FEATURE_APP_HEALTH = 'app_health';

/**
 * The key of one app across projects: where it runs (`net` = reached over the agent network, `inside` = inside the
 * agent container) and its scheme, host and port (appInstanceKey). Two projects on one app share one key, so the
 * Health page shows one row for it, used by both. `localhost` inside an agent container is not `localhost` on the
 * network, so the two never share a key.
 */
export function appHealthKey(mode: 'at_url' | 'next_to_rover' | 'inside_agent' | undefined, url: string): string {
  return `${mode === 'inside_agent' ? 'inside' : 'net'}:${appInstanceKey(url)}`;
}

/** One app a supervisor watches: its health URL and how an agent reaches it. */
export const AppHealthTarget = named(
  'AppHealthTarget',
  z.object({
    /** appHealthKey: reports carry it back. */
    key: z.string().min(1),
    /** The URL to load: the instance's URL, or the project's ready URL. */
    url: z.url(),
    /**
     * True for App inside the agent: the URL answers only inside a container that runs the app (a warm container, or
     * a job's container), never on the agent network.
     */
    inside_agent: z.boolean(),
  }),
);
export type AppHealthTarget = z.infer<typeof AppHealthTarget>;

/**
 * Where a supervisor checked from.
 * - `supervisor`: its own process, which shares the agent network (ROVERQA_AGENT_NETWORK=self).
 * - `warm`: inside a ready warm container (the agent network, or the app inside it).
 * - `job`: inside a running job container of the app (App inside the agent, no warm container).
 * - `probe`: a short-lived container of the agent image on the agent network.
 */
export const AppHealthVia = named('AppHealthVia', z.enum(['supervisor', 'warm', 'job', 'probe']));
export type AppHealthVia = z.infer<typeof AppHealthVia>;

/** One check of one app by one supervisor. */
export const AppHealthResult = named(
  'AppHealthResult',
  z.object({
    key: z.string().min(1),
    url: z.url(),
    /** `ok`: the app answered below 400. `error`: no answer (refused, DNS, timeout) or an answer of 400 or more. */
    status: z.enum(['ok', 'error']),
    /** The HTTP status it answered; null without an answer. */
    http_status: z.number().int().min(100).max(599).nullable(),
    /** Why it is an error, in a few words (`ECONNREFUSED`, `timed out`, `answered 502`); null when ok. */
    reason: z.string().max(APP_HEALTH_REASON_MAX).nullable(),
    /** From the request to the response headers; null without an answer. */
    latency_ms: z.number().int().nonnegative().nullable(),
    checked_at: Timestamp,
    via: AppHealthVia,
    /** `interval`: the periodic check; `job_start`: a job of this app started on the host; `request`: `apps.check`. */
    trigger: z.enum(['interval', 'job_start', 'request']),
  }),
);
export type AppHealthResult = z.infer<typeof AppHealthResult>;

/** Who produced a Health row's result: a host, an agent at job start, or control itself. */
export const HealthCheckSource = named(
  'HealthCheckSource',
  z.object({
    by: z.enum(['host', 'agent', 'control']),
    /** The host's or agent's name; null for control. */
    name: z.string().nullable(),
    /** When it checked. */
    at: Timestamp,
  }),
);
export type HealthCheckSource = z.infer<typeof HealthCheckSource>;

/**
 * The health of one app instance as records carry it (docs/reference/engine-contract.md): who checked (`reporter`),
 * what (`check`: the app answers, or it shows its start screen), and the result. A check that could not run is an
 * unknown result, never healthy or unhealthy.
 */
export const AppHealth = named(
  'AppHealth',
  z.object({
    app_instance: AppInstanceId,
    check: z.enum(['reachable', 'start_screen']),
    result: Known(z.enum(['healthy', 'unhealthy'])),
    at: Timestamp,
    reporter: z.enum(['host', 'agent']),
  }),
);
export type AppHealth = z.infer<typeof AppHealth>;
