import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FixtureBundle,
  FixtureFiles,
  type FixtureKey,
  HostFixtureFiles,
  type ImageRef,
  JOIN_TOKEN_TTL_MS,
  SettingsFixtureFiles,
} from '../src/index.js';

const DIR = fileURLToPath(new URL('../fixtures/taskboard/', import.meta.url));
const BLOBS = fileURLToPath(new URL('../fixtures/blobs/', import.meta.url));
const load = (k: FixtureKey): unknown => JSON.parse(readFileSync(`${DIR}${k}.json`, 'utf8'));

describe('fixtures', () => {
  const keys = Object.keys(FixtureFiles) as FixtureKey[];

  it.each(Object.keys(SettingsFixtureFiles) as (keyof typeof SettingsFixtureFiles)[])(
    'settings fixture %s.json validates against its schema',
    (k) => {
      const r = SettingsFixtureFiles[k].safeParse(JSON.parse(readFileSync(`${DIR}${k}.json`, 'utf8')));
      if (!r.success) throw new Error(`${k}: ${JSON.stringify(r.error.issues.slice(0, 5), null, 1)}`);
    },
  );

  it.each(Object.keys(HostFixtureFiles) as (keyof typeof HostFixtureFiles)[])('hosts fixture %s.json validates against its schema', (k) => {
    const r = HostFixtureFiles[k].safeParse(JSON.parse(readFileSync(`${DIR}${k}.json`, 'utf8')));
    if (!r.success) throw new Error(`${k}: ${JSON.stringify(r.error.issues.slice(0, 5), null, 1)}`);
  });

  it('pending sample hosts carry a join expiry; joined ones do not', () => {
    const hosts = HostFixtureFiles.hosts.parse(JSON.parse(readFileSync(`${DIR}hosts.json`, 'utf8')));
    for (const h of hosts) {
      if (h.status === 'pending') expect(Date.parse(h.join_expires_at!)).toBe(Date.parse(h.created_at) + JOIN_TOKEN_TTL_MS);
      else expect(h.join_expires_at).toBeNull();
    }
    // Optional: a Host from a control that predates the field still parses.
    const { join_expires_at: _, ...old } = hosts[0]!;
    expect(HostFixtureFiles.hosts.safeParse([old]).success).toBe(true);
  });

  it.each(keys)('%s.json validates against its schema', (k) => {
    const r = FixtureFiles[k].safeParse(load(k));
    if (!r.success) throw new Error(`${k}: ${JSON.stringify(r.error.issues.slice(0, 5), null, 1)}`);
  });

  const b = FixtureBundle.parse(Object.fromEntries(keys.map((k) => [k, load(k)])));

  it('has the advertised size', () => {
    expect(b.runs).toHaveLength(3);
    expect(b.steps.length).toBeGreaterThanOrEqual(140);
    expect(b.screens.length).toBeGreaterThanOrEqual(15);
    expect(b.flows.length).toBeGreaterThanOrEqual(3);
    expect(new Set(b.findings.map((f) => f.status)).size).toBe(3);
    expect(b.usage_records.length).toBeGreaterThan(0);
  });

  it('has unique ids', () => {
    for (const k of keys) {
      const v = b[k];
      if (!Array.isArray(v)) continue;
      const ids = v.map((x) => ('id' in x ? x.id : 'observation_id' in x ? x.observation_id : null)).filter(Boolean);
      expect(new Set(ids).size, k).toBe(ids.length);
    }
  });

  it('is referentially consistent', () => {
    const has = (xs: { id: string }[]) => new Set(xs.map((x) => x.id));
    const runs = has(b.runs);
    const jobs = has(b.jobs);
    const sessions = has(b.sessions);
    const steps = has(b.steps);
    const obs = has(b.observations);
    const screens = has(b.screens);
    const personas = new Set(b.project.personas.map((p) => p.id));
    for (const j of b.jobs) {
      if (j.run_id) expect(runs.has(j.run_id)).toBe(true);
      expect(personas.has(j.persona_id)).toBe(true);
    }
    for (const s of b.sessions) expect(jobs.has(s.job_id)).toBe(true);
    for (const s of b.steps) {
      expect(sessions.has(s.session_id)).toBe(true);
      expect(jobs.has(s.job_id)).toBe(true);
      for (const o of s.observation_ids) expect(obs.has(o)).toBe(true);
    }
    for (const o of b.observations) {
      expect(steps.has(o.step_id)).toBe(true);
      expect(sessions.has(o.session_id)).toBe(true);
    }
    for (const m of b.screen_members) {
      expect(obs.has(m.observation_id)).toBe(true);
      expect(screens.has(m.screen_id)).toBe(true);
    }
    for (const t of b.transitions) {
      expect(screens.has(t.from_screen_id)).toBe(true);
      expect(screens.has(t.to_screen_id)).toBe(true);
    }
    for (const f of b.flows) for (const s of f.screen_ids) expect(screens.has(s)).toBe(true);
    for (const f of b.findings) {
      expect(steps.has(f.reported_step_id)).toBe(true);
      for (const a of f.repro_attempts) expect(jobs.has(a.job_id)).toBe(true);
    }
    for (const u of b.usage_records) if (u.step_id) expect(steps.has(u.step_id)).toBe(true);
  });

  it('has gapless step seq per session', () => {
    for (const s of b.sessions) {
      const seqs = b.steps.filter((x) => x.session_id === s.id).map((x) => x.seq);
      expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    }
  });

  it('derived layer agrees with raw observations (every observation assigned; counts match)', () => {
    expect(b.screen_members.length).toBe(b.observations.length);
    for (const s of b.screens) {
      const mine = b.screen_members.filter((m) => m.screen_id === s.id);
      expect(mine.length, s.id).toBe(s.observation_count);
      expect(mine.map((m) => m.observation_id)).toContain(s.canonical_observation_id);
      // Same identity key for all members: the exact-match pre-filter holds.
      for (const m of mine) {
        const o = b.observations.find((x) => x.id === m.observation_id);
        expect(o?.identity_key).toEqual(s.identity_key);
      }
    }
    // Corrections are anchored on raw observation ids.
    for (const c of b.corrections) {
      const anchors =
        c.change.kind === 'merge'
          ? c.change.anchor_observation_ids
          : c.change.kind === 'rename'
            ? [c.change.anchor_observation_id]
            : c.change.groups.flat();
      for (const a of anchors) expect(b.observations.some((o) => o.id === a)).toBe(true);
    }
  });

  it('every referenced image exists and matches its hash', () => {
    const refs = new Map<string, ImageRef>();
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) {
        for (const x of v) visit(x);
      } else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.sha256 === 'string' && o.mime === 'image/png') refs.set(o.sha256, o as unknown as ImageRef);
        for (const x of Object.values(o)) visit(x);
      }
    };
    visit(b);
    expect(refs.size).toBeGreaterThan(10);
    for (const sha of refs.keys()) {
      const p = `${BLOBS}${sha}.png`;
      expect(existsSync(p), p).toBe(true);
      expect(createHash('sha256').update(readFileSync(p)).digest('hex')).toBe(sha);
    }
  });

  it('never contains credential values, only references', () => {
    const text = keys.map((k) => readFileSync(`${DIR}${k}.json`, 'utf8')).join('\n');
    expect(text).toContain('{{cred:');
    expect(text).not.toMatch(/password"\s*:\s*"(?!\{\{cred:)/i);
  });
});
