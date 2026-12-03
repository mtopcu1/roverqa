// Pure view models for the Settings section: health rows, secrets, vision test results, hosts and the Add host
// checklist. No React here, so everything is unit-tested directly.
import {
  type HealthCheck,
  type HealthStatus,
  type Host,
  type HostSlot,
  JOIN_TOKEN_TTL_MS,
  MIN_VISION_CONTEXT_TOKENS,
  type SecretMeta,
  SecretName,
  slotsInUse,
  type VisionHealth,
} from '@roverqa/shared';
import type { z } from 'zod';
import { ApiRequestError } from './api.js';
import type { Tone } from './derive.js';
import { fmtSpan, toMs } from './format.js';

type VisionHealthT = z.infer<typeof VisionHealth>;

const DAY = 86_400_000;

// ------------------------------------------------------------------ health

export const healthTone = (s: HealthStatus): Tone => ({ ok: 'accent', warn: 'warn', fail: 'danger', unknown: 'neutral' })[s] as Tone;

/** Sidebar footer line: "All checks OK", "1 warning", "2 failing · 1 warning". */
export function healthHeadline(s: { ok: number; warn: number; fail: number; checked_at: string | null }): string {
  if (!s.checked_at) return 'Not checked yet';
  const parts: string[] = [];
  if (s.fail) parts.push(`${s.fail} failing`);
  if (s.warn) parts.push(`${s.warn} warning${s.warn === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'All checks OK';
}

/** "checked 30 s ago" with second precision under a minute (checks re-run every 60 s). */
export function checkedAgo(iso: string | null | undefined, now: number): string {
  const t = toMs(iso);
  if (t == null) return 'not checked yet';
  return `checked ${fmtSpan(Math.max(0, now - t))} ago`;
}

/** Who checked a target app row and when: "checked by host gpu-box, 12 s ago"; null for a row without a source. */
export function checkSource(c: Pick<HealthCheck, 'source'>, now: number): string | null {
  const s = c.source;
  const t = toMs(s?.at);
  if (!s || t == null) return null;
  const ago = `${fmtSpan(Math.max(0, now - t))} ago`;
  if (s.by === 'host') return `checked by host ${s.name ?? '?'}, ${ago}`;
  if (s.by === 'agent') return `reported by ${s.name ? `agent ${s.name}` : 'an agent'} at job start, ${ago}`;
  return `checked by control, ${ago}`;
}

/** One unhealthy app instance: "app-1 · start screen check failed: the app shows a blank page · said the agent 3 min ago". */
export function unhealthyInstance(u: NonNullable<HealthCheck['unhealthy']>[number], now: number): string {
  const t = toMs(u.at);
  const check = u.check === 'start_screen' ? 'start screen' : 'reachable';
  const what = u.detail ? `: ${u.detail}` : '';
  const when = t == null ? '' : ` ${fmtSpan(Math.max(0, now - t))} ago`;
  return `${u.instance_id} · ${check} check failed${what} · said ${u.reporter === 'host' ? 'a host' : 'the agent'}${when}`;
}

/** "used by TaskBoard" / "used by 3 projects: Shop, Admin, Docs"; null without projects. */
export function usedBy(c: Pick<HealthCheck, 'used_by'>): string | null {
  const list = c.used_by ?? [];
  if (!list.length) return null;
  const names = list.map((p) => p.name).join(', ');
  return list.length === 1 ? `used by ${names}` : `used by ${list.length} projects: ${names}`;
}

// ------------------------------------------------------------------ secrets

/** "12 d ago" (age), or "74 d left" / "expired" when the secret has an expiry. */
export function secretAge(s: Pick<SecretMeta, 'updated_at' | 'expires_at'>, now: number): { text: string; tone: Tone } {
  const exp = toMs(s.expires_at);
  if (exp != null) {
    const left = exp - now;
    if (left <= 0) return { text: 'expired', tone: 'danger' };
    const d = Math.floor(left / DAY);
    return { text: d >= 1 ? `${d} d left` : `${fmtSpan(left)} left`, tone: d < 14 ? 'warn' : 'neutral' };
  }
  const age = now - (toMs(s.updated_at) ?? now);
  const d = Math.floor(age / DAY);
  return { text: d >= 1 ? `${d} d ago` : 'today', tone: 'neutral' };
}

const KIND_LABEL: Record<SecretMeta['kind'], string> = { api_key: 'API key', token: 'Token', login: 'Login', other: 'Secret' };

/** "API key · used by Vision · local GPU, GitHub" or "Token · not used yet". */
export function secretUsage(s: Pick<SecretMeta, 'kind' | 'used_by'>): string {
  const uses = [...new Set(s.used_by.map((u) => u.label))];
  return `${KIND_LABEL[s.kind]} · ${uses.length ? `used by ${uses.join(', ')}` : 'not used yet'}`;
}

/**
 * Control refused a delete because config still uses the secret (409): what uses it, in dashboard words. Null for any
 * other failure (a network blip, a server error), which says nothing about its use and must never lead to a forced delete.
 */
export function secretInUse(error: unknown): string | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  const d = error.details;
  const usedBy = d && typeof d === 'object' && 'used_by' in d && Array.isArray(d.used_by) ? d.used_by : [];
  const labels = [
    ...new Set(
      usedBy.flatMap((u: unknown) => (u && typeof u === 'object' && 'label' in u && typeof u.label === 'string' ? [u.label] : [])),
    ),
  ];
  const what = labels.length ? `Still used by ${labels.join(', ')}.` : 'Still in use.';
  return `${what} Delete anyway removes it; what uses it then fails until you pick another secret there.`;
}

const BOUND_WORDS = new Map([
  ['<=', 'At most'],
  ['<', 'Less than'],
  ['>=', 'At least'],
  ['>', 'More than'],
]);

/** Control's validation text for one field ("Too big: expected number to be <=100") in plain words ("At most 100"). */
export function plainFieldMessage(message: string): string {
  const bound = /expected \w+ to (?:be|have) ([<>]=?)\s*(-?[\d.]+)/.exec(message);
  const words = BOUND_WORDS.get(bound?.[1] ?? '');
  if (bound && words) return `${words} ${bound[2]}`;
  if (/expected int\b/.test(message)) return 'Must be a whole number';
  const text = message.replace(/^Invalid input:\s*/, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The summary of a rejected save: each field by the label the form shows for it (`labels`: API path → label), not by its
 * API path. Null when the error has no field details.
 */
export function fieldSummary(error: unknown, labels: ReadonlyMap<string, string>): string | null {
  if (!(error instanceof ApiRequestError) || !error.fields.length) return null;
  const parts = error.fields.map((f) => {
    const label = fieldLabel(f.path, labels);
    return label ? `${label}: ${plainFieldMessage(f.message)}` : plainFieldMessage(f.message);
  });
  return `Not saved. Check the marked fields: ${parts.join('; ')}`;
}

/** Does the error at `errorPath` belong to the field at `fieldPath` (the field itself or a part of it, e.g. one label)? */
export const pathWithin = (errorPath: string, fieldPath: string) => errorPath === fieldPath || errorPath.startsWith(`${fieldPath}.`);

/**
 * The label a form registered for `path` (or for the field it is part of). A path no field registered still reads as
 * words, never as an API path: `vision_endpoints.0.request_timeout_ms` → "Request timeout ms".
 */
function fieldLabel(path: string, labels: ReadonlyMap<string, string>): string {
  for (const [p, label] of labels) if (pathWithin(path, p)) return label;
  const last =
    path
      .split('.')
      .filter((s) => !/^\d+$/.test(s))
      .pop() ?? '';
  const words = last.replaceAll('_', ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Is `name` a valid secret name (the contract's SecretName)? */
export const isSecretName = (name: string): boolean => SecretName.safeParse(name).success;

/** `secret:NAME` → NAME; null for env: refs and anything else. */
export function secretNameOf(ref: string | null | undefined): string | null {
  const m = ref?.match(/^secret:(.+)$/);
  return m ? m[1]! : null;
}

// ------------------------------------------------------------------ vision endpoint test

export interface TestItem {
  label: string;
  ok: boolean | null;
}

/** The four checks of "Test connection": reachable, instruct (no thinking), context ≥ 24k, locate latency. */
export function visionTestItems(h: VisionHealthT): TestItem[] {
  return [
    { label: h.reachable ? 'reachable' : 'not reachable', ok: h.reachable },
    {
      label: h.thinking_detected == null ? 'instruct: unknown' : h.thinking_detected ? 'thinks: use the instruct model' : 'instruct',
      ok: h.thinking_detected == null ? null : !h.thinking_detected,
    },
    {
      label: h.context_tokens == null ? 'context unknown' : `context ${h.context_tokens}`,
      ok: h.context_tokens == null ? null : h.context_tokens >= MIN_VISION_CONTEXT_TOKENS,
    },
    { label: h.latency_ms == null ? 'locate: no answer' : `locate ${(h.latency_ms / 1000).toFixed(1)} s`, ok: h.latency_ms != null },
  ];
}

// ------------------------------------------------------------------ hosts

const PLATFORM_LABEL: Record<Host['platform'], string> = {
  docker: 'Docker · supervisor',
  'windows-native': 'Windows · native',
  'linux-native': 'Linux · native',
  manual: 'Manual · agent token',
};
export const platformLabel = (p: Host['platform']) => PLATFORM_LABEL[p];

/** The last software update of a host, under its version: in progress, done, or failed with the supervisor's reason. */
export function hostUpdateLine(h: Pick<Host, 'update'>): { text: string; tone: Tone } | null {
  const u = h.update;
  if (!u) return null;
  if (u.state === 'failed') return { text: `Update failed: ${u.detail ?? 'no reason given'}`, tone: 'danger' };
  if (u.state === 'done') return { text: u.detail ? `Updated: ${u.detail}` : 'Updated', tone: 'neutral' };
  return { text: `Update: ${u.state}…`, tone: 'info' };
}

/** Status badge of a host row. */
export function hostBadge(h: Pick<Host, 'status' | 'draining' | 'agents_running'>): { label: string; tone: Tone } {
  if (h.status === 'revoked') return { label: 'Revoked', tone: 'danger' };
  if (h.status === 'pending') return { label: 'Pending', tone: 'info' };
  if (h.status === 'offline') return { label: 'Offline', tone: 'neutral' };
  if (h.status === 'degraded') return { label: 'Degraded', tone: 'warn' };
  if (h.draining) return { label: 'Draining', tone: 'warn' };
  return h.agents_running > 0 ? { label: 'Running', tone: 'accent' } : { label: 'Idle', tone: 'neutral' };
}

/** Dot colour before the host name. */
export function hostDot(h: Pick<Host, 'status'>): Tone {
  return ({ online: 'accent', degraded: 'warn', pending: 'info', offline: 'neutral', revoked: 'danger' } as const)[h.status];
}

/** "4 / 6 running", "0 / 1 · doctor failed", "waiting to enroll". */
export function hostAgents(h: Pick<Host, 'status' | 'agents_running' | 'max_agents' | 'doctor' | 'draining' | 'slots'>): string {
  if (h.status === 'pending') return `0 / ${h.max_agents} · waiting to join`;
  const base = `${slotsInUse(h)} / ${h.max_agents}`;
  if (h.doctor?.status === 'fail') return `${base} · doctor failed`;
  if (h.draining) return `${base} · draining`;
  return `${base} running`;
}

export interface HostLoad {
  cpu: number;
  ram: number;
  /** Bar fill (the higher of CPU and RAM) and its tone. */
  bar: number;
  tone: Tone;
  text: string;
}

export function hostLoad(h: Pick<Host, 'resources'>): HostLoad | null {
  const r = h.resources;
  if (!r) return null;
  const cpu = Math.round(r.cpu_load_pct);
  const ram = r.mem_total_mb ? Math.round((r.mem_used_mb / r.mem_total_mb) * 100) : 0;
  const bar = Math.max(cpu, ram);
  return { cpu, ram, bar, tone: bar >= 90 ? 'danger' : bar >= 75 ? 'warn' : 'accent', text: `CPU ${cpu}% · RAM ${ram}%` };
}

/** Last seen as a short span: "2 s", "4 min", "—". */
export function lastSeen(iso: string | null | undefined, now: number): string {
  const t = toMs(iso);
  return t == null ? '—' : fmtSpan(Math.max(0, now - t));
}

/**
 * When a pending host's join token expires: `join_expires_at` from control, or, for a control that predates that
 * field, the token issued at creation (60 min TTL).
 */
export const joinTokenExpiry = (h: Pick<Host, 'created_at' | 'join_expires_at'>) =>
  h.join_expires_at ? Date.parse(h.join_expires_at) : Date.parse(h.created_at) + JOIN_TOKEN_TTL_MS;

export interface HostsSummary {
  hosts: number;
  slotsUsed: number;
  slotsMax: number;
  image: string | null;
  pending: number;
  /** ms until the soonest pending join token expires (null when none is pending or all expired). */
  pendingExpiresIn: number | null;
}

export function hostsSummary(hosts: readonly Host[], now: number): HostsSummary {
  const live = hosts.filter((h) => h.status !== 'revoked' && h.platform !== 'manual');
  const pending = live.filter((h) => h.status === 'pending');
  const expiries = pending.map(joinTokenExpiry).filter((t) => t > now);
  const images = new Map<string, number>();
  for (const h of live) if (h.agent_image) images.set(h.agent_image, (images.get(h.agent_image) ?? 0) + 1);
  const image = [...images.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const slots = hosts.filter((h) => h.status === 'online' || h.status === 'degraded');
  return {
    hosts: live.length,
    slotsUsed: slots.reduce((n, h) => n + slotsInUse(h), 0),
    slotsMax: slots.reduce((n, h) => n + h.max_agents, 0),
    image,
    pending: pending.length,
    pendingExpiresIn: expiries.length ? Math.min(...expiries) - now : null,
  };
}

/** Short image name for the summary card: drops the registry host ("registry.example.com/app:1.4" → "app:1.4"). */
export const shortImage = (image: string) => image.split('/').at(-1) ?? image;

/** Agents that fit on a host: one per 2 CPUs and 4 GB RAM (the agent container's budget), capped by `max`. */
export function agentsThatFit(h: Pick<Host, 'resources'>, max: number): number | null {
  const r = h.resources;
  if (!r) return null;
  return Math.min(max, Math.floor(r.cpu_count / 2), Math.floor(r.mem_total_mb / 4096));
}

export type CheckState = 'ok' | 'fail' | 'wait' | 'todo';
export interface ChecklistItem {
  key: string;
  state: CheckState;
  text: string;
}

/** The live connection checklist of the Add host dialog, from the polled host. */
export function connectionChecklist(h: Host): ChecklistItem[] {
  const connected = h.status !== 'pending' && h.status !== 'revoked';
  const items: ChecklistItem[] = [
    {
      key: 'connected',
      state: connected ? 'ok' : h.status === 'revoked' ? 'fail' : 'wait',
      text: connected ? `Host connected · ${h.name}${h.version ? ` · v${h.version}` : ''}` : 'Waiting for the host to connect…',
    },
  ];
  if (h.platform === 'docker') {
    const d = h.docker;
    items.push({
      key: 'docker',
      state: !d ? (connected ? 'wait' : 'todo') : d.reachable && d.image_present !== false ? 'ok' : 'fail',
      text: !d
        ? 'Docker reachable'
        : !d.reachable
          ? `Docker not reachable${d.error ? `: ${d.error}` : ''}`
          : `Docker reachable · ${h.agent_image ? `image ${shortImage(h.agent_image)} ${d.image_present === false ? 'missing' : 'present'}` : 'no agent image set yet'}`,
    });
  }
  const fit = agentsThatFit(h, h.max_agents);
  items.push({
    key: 'resources',
    state: h.resources ? 'ok' : connected ? 'wait' : 'todo',
    text: h.resources
      ? `Resources: ${h.resources.cpu_count} CPU · ${Math.round(h.resources.mem_total_mb / 1024)} GB RAM → ${fit} agent${fit === 1 ? '' : 's'} fit`
      : 'Resources',
  });
  const doc = h.doctor;
  items.push({
    key: 'doctor',
    state: !doc ? (connected ? 'wait' : 'todo') : doc.status === 'fail' ? 'fail' : 'ok',
    text: !doc
      ? connected
        ? 'Doctor: checking display + browser in a test container…'
        : 'Doctor'
      : doc.status === 'ok'
        ? 'Doctor passed'
        : `Doctor ${doc.status === 'fail' ? 'failed' : 'warns'}: ${doc.checks.find((c) => c.status !== 'ok')?.detail ?? ''}`,
  });
  return items;
}

// ------------------------------------------------------------------ host containers (slots)

export interface SlotRow {
  key: string;
  /** Container state for people, and its dot tone. */
  state: string;
  tone: Tone;
  kind: string;
  /** What the job does: mission goal, "Discovery", "Verify: <finding title>". */
  label: string;
  /** Where the job's work shows up: the finding for a verification, else its run. */
  href: string | null;
  container: string;
  /** How long the slot has been in use. */
  age: number;
}

const SLOT_STATE: Record<HostSlot['state'], { state: string; tone: Tone }> = {
  starting: { state: 'Starting', tone: 'info' },
  running: { state: 'Running', tone: 'accent' },
  stopping: { state: 'Finishing', tone: 'neutral' },
};
const SLOT_KIND: Record<HostSlot['kind'], string> = { discovery: 'Discovery', mission: 'Mission', repro: 'Verification' };

/** One row per container on the host, oldest first (as control sends them). */
export function hostSlotRows(h: Pick<Host, 'slots'>, now: number): SlotRow[] {
  return (h.slots ?? []).map((s) => ({
    key: s.job_id,
    ...SLOT_STATE[s.state],
    kind: SLOT_KIND[s.kind],
    label: s.label,
    href: s.finding_id ? `/findings/${s.finding_id}` : s.run_id ? `/runs/${s.run_id}` : null,
    container: s.container_id ? s.container_id.slice(0, 12) : 'not started yet',
    age: Math.max(0, now - Date.parse(s.started_at)),
  }));
}
