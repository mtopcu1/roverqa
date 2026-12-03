// Control has one path per run, behind the checker seam. The second truths that ran beside it stay removed: the
// "is the engine on?" question asked on every call, a lead group key and screen ids control computed itself, records
// it filled in for a checker, lead statuses of its own, and job outcomes read back from their text.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith('.ts') ? [path] : [];
  });
}

const FILES = sources(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, 'utf8') }));

/** Not code that reads: the row types generated from the schema, the migrations, and the memory reset, which names the tables it empties. */
const reads = (file: string) => file !== 'memory/reset.ts' && !file.startsWith('db/') && !file.endsWith('.gen.ts');

/** The files under src whose text matches, by their path. */
const mentioning = (pattern: RegExp, only: (file: string) => boolean = () => true) =>
  FILES.filter((f) => only(f.file) && pattern.test(f.text)).map((f) => f.file);

describe('the second truths of control stay removed', () => {
  it('has no module that only served a removed path', () => {
    const gone = ['engine/map-steering.ts'];
    expect(gone.filter((f) => existsSync(join(SRC, f)))).toEqual([]);
  });

  it.each([
    ['the lead inbox control filled by polling beside the checker', /\bEngineLeads\b|\bStoredLeadStatus\b|engine_lead_cursors/],
    ['a group key for leads computed by control', /\bleadGroupKey\b|\bgroupHead\b|\bgroupLeads\b|\bbuildLeadInbox\b/],
    ['a finding id computed from a lead', /\bleadFindingId\b/],
    ['a vision record filled in for a lead', /\bleadSuspect\b|\bleadBasis\b|\bfindingSuspect\b/],
    ['lead statuses of control', /'unmapped'|'capped'|engine_lead_suspects_per_screen/],
    [
      'plans and rounds asked per finding beside the lead checks',
      /\bEngineVerification\b|\bengineVerification\b|\bverifyAssignment\b|\bonVerifyAttempt\b/,
    ],
    ['the fact outbox beside the record streams', /\bEngineFacts\b|engine_fact_outbox|\bfactStream\b/],
    [
      'a second map store with ids translated between two maps',
      /\bEngineMapStore\b|\bEngineMapViews\b|\bEngineSteeringFeed\b|\bscreenOfObservation\b/,
    ],
  ])('has no %s', (_what, pattern) => {
    expect(mentioning(pattern, reads)).toEqual([]);
  });

  it('reads the tables of the removed paths in one file only, the reader of what was stored before', () => {
    const tables = /\bengine_(leads|fact_refs|map_state|screens|screen_ids|steering|verify_jobs|verify_attempts)\b/;
    // The list of leads, the rule statistics and the cost card all go through it; nothing is written there any more.
    expect(mentioning(tables, reads)).toEqual(['engine/stored-before.ts']);
    expect(mentioning(/\bengine_verifications\b/, reads)).toEqual(['engine/stored-before.ts']);
    expect(mentioning(/(INSERT INTO|UPDATE|DELETE FROM) engine_/, reads)).toEqual([]);
  });

  it('asks which checker a run has, never whether the engine is on, outside the engine client and its settings', () => {
    const asks = /\bengine\.(enabled|serves)\b|\bclient\.enabled\b/;
    const may = new Set(['checker/choice.ts', 'engine/client.ts', 'engine/ruleset.ts', 'engine/cost.ts', 'engine/views.ts']);
    expect(mentioning(asks, (file) => !may.has(file) && !file.startsWith('health/') && !file.startsWith('usage/'))).toEqual([]);
  });

  it('starts no periodic task under an "engine enabled" condition', () => {
    const context = FILES.find((f) => f.file === 'context.ts')?.text ?? '';
    expect(context).not.toMatch(/if \(this\.config\.engine\.enabled\)/);
  });

  it('reads no job outcome back from its text', () => {
    expect(mentioning(/outcome_summary\?*\.(startsWith|includes|match)\(|\bREPRO_TIMEOUT_NOTE\b/)).toEqual([]);
  });

  it('names no lead status of the removed inbox, and writes nothing to what was stored before, also in the memory reset', () => {
    const reset = FILES.find((f) => f.file === 'memory/reset.ts')?.text ?? '';
    expect(reset).not.toMatch(/'capped'|'unmapped'/);
    expect(reset).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM) engine_(leads|verifications)\b/);
  });

  it('never asks a target app itself: its rows on the Health page read what hosts and agents reported', () => {
    const rows = ['health/checks-target.ts', 'health/app-health.ts', 'health/instances.ts'];
    const text = FILES.filter((f) => rows.includes(f.file)).map((f) => f.text);
    expect(text).toHaveLength(rows.length);
    for (const t of text) expect(t).not.toMatch(/\bfetch\(|control probes/);
    expect(mentioning(/without it control probes alone/)).toEqual([]);
  });

  it('steers over one pair of map tables', () => {
    expect(mentioning(/\bMapTables\b|\bOWN_MAP_TABLES\b/)).toEqual([]);
  });
});
