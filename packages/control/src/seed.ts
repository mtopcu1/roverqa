// Dev seed: load a shared fixture dataset (default: taskboard) into a control database, so the dashboard can run
// against a real control. Raw data is inserted as-is, and so is the fixture's derived map (same screen ids as the
// fixture files). `rebuild-map` afterwards re-derives the map with control's own matcher.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FixtureBundle } from '@roverqa/shared';
import type { Control } from './context.js';
import { sharedFixturesDir } from './fixtures.js';
import { json, one, upsert } from './store/rows.js';

export interface SeedResult {
  project_id: string;
  counts: Record<string, number>;
}

export async function seedFixtures(ctl: Control, b: FixtureBundle, opts: { blobsDir?: string } = {}): Promise<SeedResult> {
  const db = ctl.db;
  const projectId = b.project.id;
  const settings = ctl.settings.get();
  if (!settings.vision_endpoints.some((e) => e.id === b.project.vision_roles.insight_endpoint_id)) {
    ctl.settings.update({
      vision_endpoints: [
        ...settings.vision_endpoints,
        {
          id: b.project.vision_roles.insight_endpoint_id,
          name: 'Local vision model (seed)',
          base_url: 'http://localhost:8000/v1',
          api_key_ref: 'env:ROVERQA_VISION_KEY',
          model: 'Qwen/Qwen3-VL-8B-Instruct-FP8',
          family: 'qwen3-vl',
          max_context_tokens: 32768,
          max_image: { width: 1920, height: 1080 },
          max_concurrent_agents: 2,
          thinking: 'disabled',
          fallback_endpoint_id: null,
          request_timeout_ms: 180000,
          keep_warm: true,
        },
      ],
    });
  }

  ctl.store.putProject(b.project);
  db.transaction(() => {
    for (const a of b.agents) {
      upsert(db, 'agents', {
        id: a.id,
        name: a.name,
        platform: a.platform,
        version: a.version,
        status: 'offline',
        current_job_id: null,
        last_heartbeat_at: a.last_heartbeat_at,
        created_at: a.created_at,
      });
    }
    for (const r of b.runs) ctl.store.putRun(r);
    for (const j of b.jobs) ctl.store.putJob(j);
    for (const s of b.sessions) ctl.store.putSession(s);
    for (const s of b.steps) ctl.store.putStep(s);
  })();

  await ctl.map.importObservations([...b.observations].sort((x, y) => x.captured_at.localeCompare(y.captured_at)));

  db.transaction(() => {
    const rowidBefore = (at: string) =>
      one<{ r: number | null }>(db, 'SELECT MAX(rowid) AS r FROM observations WHERE project_id = ? AND captured_at <= ?', projectId, at)
        ?.r ?? 0;
    for (const c of b.corrections) {
      upsert(db, 'corrections', {
        id: c.id,
        project_id: c.project_id,
        kind: c.change.kind,
        change_json: json(c.change),
        created_at: c.created_at,
        created_by: c.created_by,
        undone_at: c.undone_at,
        after_observation_rowid: rowidBefore(c.created_at),
      });
    }
    // Derived layer exactly as in the fixture.
    for (const d of b.derivations) upsert(db, 'derivations', { ...d });
    for (const s of b.screens) {
      upsert(db, 'screens', {
        id: s.id,
        project_id: s.project_id,
        name: s.name,
        name_source: s.name_source,
        key_area: s.identity_key.area,
        key_kind: s.identity_key.kind,
        key_overlay: s.identity_key.overlay,
        canonical_observation_id: s.canonical_observation_id,
        canonical_text: s.canonical_text,
        thumbnail_json: s.thumbnail ? json(s.thumbnail) : null,
        visit_count: s.visit_count,
        observation_count: s.observation_count,
        first_seen_at: s.first_seen_at,
        last_seen_at: s.last_seen_at,
        regions_seen_json: json(s.regions_seen),
        has_unseen_scroll: s.has_unseen_scroll ? 1 : 0,
        seed_only: s.seed_only ? 1 : 0,
        changed_in_build: s.changed_in_build,
        derivation_id: s.derivation_id,
      });
    }
    for (const m of b.screen_members) upsert(db, 'screen_members', { ...m });
    for (const t of b.transitions) {
      upsert(db, 'transitions', {
        id: t.id,
        project_id: t.project_id,
        from_screen_id: t.from_screen_id,
        to_screen_id: t.to_screen_id,
        action: t.action,
        action_kind: t.action_kind,
        replay_json: json(t.replay),
        traversals: t.traversals,
        outcome_count: t.outcome_count,
        nondeterministic: t.nondeterministic ? 1 : 0,
        first_step_id: t.first_step_id,
        last_step_id: t.last_step_id,
        last_seen_at: t.last_seen_at,
        derivation_id: t.derivation_id,
      });
    }
    for (const p of b.uncertain_pairs) {
      upsert(db, 'uncertain_pairs', { ...p });
      if (p.status !== 'open') {
        upsert(db, 'pair_resolutions', {
          observation_id: p.observation_id,
          project_id: p.project_id,
          same: p.status === 'resolved_same' ? 1 : 0,
          correction_id: p.resolution_correction_id,
          resolved_at: p.created_at,
        });
      }
    }
    for (const f of b.findings) {
      db.prepare(
        `INSERT INTO findings (id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
           reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at, repro_analysis_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
      ).run(
        f.id,
        f.project_id,
        f.status,
        f.title,
        f.severity,
        f.expected,
        f.actual,
        f.reported_steps,
        f.symptom_check,
        f.screen_id,
        f.reported_step_id,
        f.reported_session_id,
        f.reported_at,
        f.dedupe_key,
        f.duplicate_of,
        json(f.evidence),
        json(f.repro_path),
        f.issue ? json(f.issue) : null,
        f.updated_at,
        f.repro_analysis ? json(f.repro_analysis) : null,
      );
      if (!one(db, 'SELECT 1 FROM finding_events WHERE finding_id = ?', f.id)) {
        for (const e of f.history) {
          db.prepare('INSERT INTO finding_events (finding_id, at, from_status, to_status, actor, note) VALUES (?, ?, ?, ?, ?, ?)').run(
            f.id,
            e.at,
            e.from,
            e.to,
            e.actor,
            e.note,
          );
        }
      }
      for (const a of f.repro_attempts) {
        db.prepare(
          `INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        ).run(a.id, f.id, a.job_id, a.started_at, a.ended_at, a.outcome, a.failed_at_step, a.vision_check ? json(a.vision_check) : null);
      }
    }
    for (const c of b.claims) {
      upsert(db, 'claims', {
        id: c.id,
        project_id: c.project_id,
        job_id: c.job_id,
        agent_id: c.agent_id,
        area: c.area,
        screen_ids_json: json(c.screen_ids),
        created_at: c.created_at,
        expires_at: c.expires_at,
        released_at: c.released_at,
      });
    }
    ctl.store.putUsage(b.usage_records);
    for (const s of b.account_limits) ctl.usage.ingestLimitSample(s);
  })();

  // Flow rows + intent vectors.
  const intents = await ctl.embedder.embed(b.flows.map((f) => f.intent));
  db.transaction(() => {
    b.flows.forEach((f, i) => {
      if (one(db, 'SELECT 1 FROM flows WHERE id = ?', f.id)) return;
      const res = db
        .prepare(
          `INSERT INTO flows (id, project_id, intent, screen_ids_json, action_kinds_json, times_covered, last_covered_at, session_ids_json, derivation_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          f.id,
          f.project_id,
          f.intent,
          json(f.screen_ids),
          json(f.action_kinds),
          f.times_covered,
          f.last_covered_at,
          json(f.session_ids),
          f.derivation_id,
        );
      db.prepare('INSERT INTO vec_flow_intents (rowid, project_id, embedding) VALUES (?, ?, ?)').run(
        BigInt(res.lastInsertRowid),
        f.project_id,
        intents[i]!,
      );
    });
  })();
  ctl.map.invalidate(projectId);

  // Placeholder images.
  const blobsDir = opts.blobsDir ?? join(sharedFixturesDir(), 'blobs');
  const shas = new Set<string>();
  for (const o of b.observations) shas.add(o.image.sha256);
  for (const s of b.steps) {
    shas.add(s.screenshot_after.sha256);
    if (s.screenshot_before) shas.add(s.screenshot_before.sha256);
  }
  // Finding evidence: crops and the symptom checks' before/after images (the step viewer and the repro PDF show them).
  for (const f of b.findings) {
    for (const e of f.evidence) if (e.kind === 'screenshot' || e.kind === 'crop') shas.add(e.image.sha256);
    for (const a of f.repro_attempts) {
      if (a.vision_check) shas.add(a.vision_check.image.sha256);
      if (a.vision_check?.before_image) shas.add(a.vision_check.before_image.sha256);
    }
  }
  let blobs = 0;
  for (const sha of shas) {
    const file = join(blobsDir, `${sha}.png`);
    if (existsSync(file)) {
      ctl.blobs.put(sha, readFileSync(file), 'image/png');
      blobs++;
    }
  }

  return {
    project_id: projectId,
    counts: {
      runs: b.runs.length,
      steps: b.steps.length,
      observations: b.observations.length,
      screens: b.screens.length,
      findings: b.findings.length,
      usage_records: b.usage_records.length,
      blobs,
    },
  };
}
