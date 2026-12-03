// The agent has one way to say what it did: one input per device action, on the stream of its job. The paths that
// said it a second time are gone, and this file keeps them gone: the action fact and its writer, the kind of an
// action read from a table of names with a fallback, the retries of an act rebuilt from its frames afterwards, the
// act outcome handed on with a fact, and the replay that judged its own attempts against conditions.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as hands from '../src/hands/index.js';
import * as verify from '../src/verify/index.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f.split('\\').join('/'), text: readFileSync(join(SRC, f), 'utf8') }));

/** Source files that match `pattern`. */
const using = (pattern: RegExp) => sources.filter((s) => pattern.test(s.text)).map((s) => s.file);

describe('the agent keeps no second way to say what it did', () => {
  it.each(['hands/fact.ts', 'hands/tries.ts', 'hands/baseline.ts', 'repro/facts.ts', 'verify/runner.ts', 'verify/conditions.ts'])(
    '%s is gone',
    (file) => {
      expect(existsSync(join(SRC, file))).toBe(false);
    },
  );

  it.each(['actionFact', 'factAction', 'baselineMsFromEnv', 'DEFAULT_BASELINE_MS'])('the hands do not export %s', (name) => {
    expect(Object.keys(hands)).not.toContain(name);
  });

  it.each(['VerifyRunner', 'checkConditions'])('a verification job does not export %s', (name) => {
    expect(Object.keys(verify)).not.toContain(name);
  });

  it('no old frame is sent: an act leaves inputs, a replay leaves an attempt end', () => {
    expect(using(/'action\.fact'|'verify\.attempt'/)).toEqual([]);
  });

  it('no source names a record of the old path', () => {
    const old = [
      'ActionFact',
      'FactAction',
      'FactActionStep',
      'FactRole',
      'FactSignal',
      'FACT_SIGNALS',
      'FactSink',
      'RetryReason',
      'OutcomeClass',
      'VerifyAssignment',
      'VerifyAttempt',
      'VerifyStrategy',
    ];
    expect(using(new RegExp(`\\b(${old.join('|')})\\b`))).toEqual([]);
  });

  it('the retries of an act are not rebuilt from its frames, and no instruction is read for them', () => {
    expect(using(/\b(planTries|TryPlan|RetryTry|asksToRepeat|retryFact)\b/)).toEqual([]);
  });

  it('a job with a plan is replayed as that plan; the agent knows no other verification job', () => {
    expect(using(/\bassignment\.verify\b|\ba\.verify\b|isOldVerifyJob/)).toEqual([]);
  });
});

describe('the agent measures and reports; it decides nothing and holds nothing back (T86)', () => {
  it('a report is asked its one question and sent: no gate moves it to another step or picks another frame to compare', () => {
    const gone = [
      'runSuspectGate',
      'walkBackTrigger',
      'WalkBack',
      'RecordedStep',
      'comparableBefore',
      'BASELINE_CANDIDATES',
      'checkSameView',
      'SAME_VIEW_QUESTION',
      'gateScreenId',
      'triggerStepId',
      'alreadyVisible',
      'movedTo',
    ];
    expect(using(new RegExp(`\\b(${gone.join('|')})\\b`))).toEqual([]);
  });

  it('no act is refused for the assignment, and a skip is sent on as it was said', () => {
    expect(using(/\bassignmentRefusal\b|\bassignment_refusals\b|\brouteBeforeSkip\b|\bLEAVING\b|steering\.refusal\(/)).toEqual([]);
  });

  it('an act is for the assignment when the brain says so with the act: no words are matched against a label', () => {
    const steering = sources.find((s) => s.file === 'host/steering.ts')?.text ?? '';
    expect(steering).not.toMatch(/\bnames\(|\bFOLLOW_UPS\b|\bcontains\(|const words\b/);
    expect(using(/steering\.names\(/)).toEqual([]);
  });
});

describe('a module has one path', () => {
  it('no file only re-exports another under an old path', () => {
    for (const dir of ['runtime']) expect(existsSync(join(SRC, dir))).toBe(false);
    expect(existsSync(join(SRC, 'repro/replay.ts'))).toBe(false);
    const shims = sources.filter((s) => /keeps the old import path working/.test(s.text)).map((s) => s.file);
    expect(shims).toEqual([]);
  });
});
