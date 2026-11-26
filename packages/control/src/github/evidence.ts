// Evidence bundle and issue text for a confirmed finding, in the approved issue format (docs/issue-format.md).
// Pure functions: blobs come in through `readBlob`, facts about the run through `IssueContext`, and the GitHub calls
// live in client.ts / filer.ts. Layout on the evidence branch:
//
//   rover/<finding_id>/report.md          the issue body with relative image links
//   rover/<finding_id>/replay.json        the repro path in Rover's replay format (exact actions)
//   rover/<finding_id>/replay.yaml        the short replay shown in the issue
//   rover/<finding_id>/symptom.png        the image the symptom check looked at (often a crop)
//   rover/<finding_id>/symptom-before.png the same region before the trigger (before/after checks)
//   rover/<finding_id>/repro-<n>.png      the symptom check image of each reproduced attempt
//   rover/<finding_id>/steps/<nn>.png     the recorded screenshot after each repro step
//   rover/<finding_id>/timing-<n>.png     slow response / no reaction / second click: before the click, after the
//                                         grace period (or the first change), after the second click
//   rover/<finding_id>/repro.pdf          the full repro as one PDF: a cover and one page per step (repro-pdf.ts)
import {
  CRED_REF_PATTERN,
  FINDING_KIND_UI,
  type Finding,
  findingKind,
  REPRO_LAYER_UI,
  type ReproLayer,
  type ReproStep,
  replayRound,
  SEVERITY_MEANING,
  type SessionEnvironment,
  type Severity,
} from '@roverqa/shared';
import { trimToStateChanges } from '../findings/repro-plan.js';
import { seconds } from '../findings/timing.js';
import type { EvidenceFile } from './client.js';

/** Recorded step screenshots committed at most (the last ones, nearest the symptom). */
export const MAX_STEP_SHOTS = 12;
export const REPLAY_FORMAT = 'roverqa-replay/1';
export const TITLE_MAX = 90;
export const INTENDED_LABEL = 'rover:intended';
export const FLAKY_LABEL = 'rover:flaky';
/** `rover:repro-direct`, `-recorded`, `-inferred`, `-unexplained`: the layer that explained the finding. */
export const REPRO_LABELS: readonly string[] = Object.values(REPRO_LAYER_UI).map((x) => x.issue_label);
export const FOOTER = `<sub>Filed by Rover QA. Not a bug? Add the label \`${INTENDED_LABEL}\` and Rover won't report it again.</sub>`;

/** Facts about where and how the finding was found; everything is optional (older data, repro-only jobs). */
export interface IssueContext {
  /** Screen name as the map shows it, e.g. "Tasks › New task". */
  screen: string | null;
  /** Map area, for the `area:<area>` label. */
  area: string | null;
  run: { id: string; number: number } | null;
  persona: string | null;
  job_id: string | null;
  environment: SessionEnvironment | null;
  /** Screen names by id, for the evidence table and the sub-step results. */
  screen_names: ReadonlyMap<string, string>;
  /** Closest other finding with an issue, if the dedupe looked at one. */
  closest: { number: number; similarity: number } | null;
}

export const emptyContext = (): IssueContext => ({
  screen: null,
  area: null,
  run: null,
  persona: null,
  job_id: null,
  environment: null,
  screen_names: new Map(),
  closest: null,
});

type ImageRole = 'symptom' | 'symptom_before' | 'repro' | 'step' | 'timing';
export interface EvidenceImage {
  path: string;
  caption: string;
  role: ImageRole;
  /** Repro step index (0-based) for step shots. */
  step?: number;
}

export interface EvidencePlan {
  files: EvidenceFile[];
  /** Images in display order. */
  images: EvidenceImage[];
  /** Path of the repro PDF, when one was built. */
  pdf: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function evidenceDir(f: Pick<Finding, 'id'>): string {
  return `rover/${f.id}`;
}

/** `{{cred:name}}` → `‹secret›`: credentials never appear in an issue, not even their names. */
export function maskSecrets(s: string): string {
  return s.replace(new RegExp(CRED_REF_PATTERN.source, 'g'), '‹secret›');
}

/** Rover's own replay format: the repro path with exact actions, readable and re-runnable by `roverqa`. */
export function replayScript(f: Finding): string {
  return `${JSON.stringify(
    {
      format: REPLAY_FORMAT,
      finding_id: f.id,
      title: f.title,
      symptom_check: f.symptom_check,
      steps: f.repro_path.map((s, i) => ({
        n: i + 1,
        instruction: s.instruction,
        trigger: s.trigger,
        actions: s.actions ?? [],
        expected_screen_id: s.expected_screen_id,
      })),
    },
    null,
    2,
  )}\n`;
}

export function reproSummary(f: Finding): { reproduced: number; attempts: number } {
  const done = f.repro_attempts.filter((a) => a.outcome !== null);
  return { reproduced: done.filter((a) => a.outcome === 'reproduced').length, attempts: done.length };
}

export function buildEvidence(
  f: Finding,
  readBlob: (sha: string) => Buffer | null,
  ctx: IssueContext = emptyContext(),
  extra: { pdf?: Uint8Array | null } = {},
): EvidencePlan {
  const dir = evidenceDir(f);
  const pdf = extra.pdf ? `${dir}/repro.pdf` : null;
  const files: EvidenceFile[] = [];
  const images: EvidenceImage[] = [];
  const addImage = (sha: string, img: EvidenceImage) => {
    const b = readBlob(sha);
    if (!b) return;
    if (!files.some((x) => x.path === img.path)) files.push({ path: img.path, content: b });
    images.push(img);
  };
  const check = keyCheck(f);
  if (check) {
    addImage(check.image.sha256, { path: `${dir}/symptom.png`, caption: `After: ${check.question}`, role: 'symptom' });
    if (check.before_image)
      addImage(check.before_image.sha256, { path: `${dir}/symptom-before.png`, caption: 'Before the trigger', role: 'symptom_before' });
  }
  f.repro_attempts
    .filter((a) => a.outcome === 'reproduced' && a.vision_check && a.vision_check !== check)
    .slice(0, 3)
    .forEach((a, i) => {
      addImage(a.vision_check!.image.sha256, {
        path: `${dir}/repro-${i + 1}.png`,
        caption: `Repro attempt ${(a.index ?? i) + 1}: ${a.vision_check!.explanation}`,
        role: 'repro',
      });
    });
  timingFrames(f).forEach((e, i) => {
    addImage(e.image.sha256, { path: `${dir}/timing-${i + 1}.png`, caption: e.caption, role: 'timing' });
  });
  const withShots = f.repro_path.map((s, i) => ({ s, i })).filter(({ s }) => s.expected_after);
  for (const { s, i } of withShots.slice(-MAX_STEP_SHOTS))
    addImage(s.expected_after!.sha256, {
      path: `${dir}/steps/${pad(i + 1)}.png`,
      caption: `After step ${i + 1}${afterSecondClick(f, s) ? ' (after the second click)' : ''}: ${maskSecrets(s.instruction)}`,
      role: 'step',
      step: i,
    });
  if (pdf && extra.pdf) files.push({ path: pdf, content: Buffer.from(extra.pdf) });
  files.push({ path: `${dir}/replay.json`, content: Buffer.from(replayScript(f)) });
  files.push({ path: `${dir}/replay.yaml`, content: Buffer.from(replayYaml(f, ctx)) });
  files.push({ path: `${dir}/report.md`, content: Buffer.from(issueBody(f, ctx, images, (p) => p.slice(dir.length + 1), null, pdf)) });
  return { files, images, pdf };
}

// ------------------------------------------------------------------------------------------------ response time

/** Frames a timed finding was reported with (before, end of the grace period or first change, second click). */
export function timingFrames(f: Finding): Extract<Finding['evidence'][number], { kind: 'screenshot' }>[] {
  if (!f.timing) return [];
  const out: Extract<Finding['evidence'][number], { kind: 'screenshot' }>[] = [];
  for (const e of f.evidence)
    if (e.kind === 'screenshot' && e.step_id === f.reported_step_id && !out.some((x) => x.image.sha256 === e.image.sha256)) out.push(e);
  return out.slice(0, 3);
}

/**
 * True for the trigger step of a finding whose recorded screenshot was taken after a second click (the first click
 * did nothing for the whole grace period): its caption must never pass it off as the first click's result.
 */
function afterSecondClick(f: Finding, s: ReproStep): boolean {
  const r = f.timing?.discovery.reaction;
  return !!s.trigger && (r === 'second_click' || r === 'none');
}

/** " · load 0.42": the host load a measurement was taken at (1-minute load average per CPU); '' when not recorded. */
function loadText(load: number | undefined): string {
  return load === undefined ? '' : ` · load ${load.toFixed(2)}`;
}

/** A replay's measurement; a second-click replay also says what the second click did; the host load it was measured at. */
function measuredText(
  r: { response_ms: number | null; second_click_ms?: number | null; grace_ms: number; host_load?: number },
  at: (ms: number | null) => string,
): string {
  const load = loadText(r.host_load);
  // A first-click replay whose element changed only after the grace period: a slow response, no second click made.
  if (r.second_click_ms === undefined && r.response_ms !== null && r.response_ms > r.grace_ms)
    return `${at(r.response_ms)} (after the grace period; no second click)${load}`;
  if (r.second_click_ms === undefined) return `${at(r.response_ms)}${load}`;
  const second = r.second_click_ms === null ? 'no change either' : `first change after ${r.second_click_ms} ms`;
  return `${at(r.response_ms)}; second click: ${second}${load}`;
}

/** "Response time" lines: what was measured at discovery and on each replay, against the grace period and the limit. */
export function responseSection(f: Finding): string[] | null {
  const t = f.timing;
  if (!t) return null;
  const d = t.discovery;
  const kind = findingKind(f);
  const at = (ms: number | null) => (ms == null ? `no change within ${seconds(d.grace_ms)}` : `first change after ${ms} ms`);
  const discovery =
    d.reaction === 'second_click'
      ? `no change within ${seconds(d.grace_ms)}; a second click on the same element worked`
      : d.reaction === 'none'
        ? `no change within ${seconds(d.grace_ms)}, also not after a second click`
        : at(d.response_ms);
  const out = ['### Response time', '| Run | Measured |', '|---|---|', `| Discovery | ${discovery}${loadText(d.host_load)} |`];
  let group: string | null = null;
  f.repro_attempts
    .filter((a) => a.outcome !== null && a.outcome !== 'error')
    .forEach((a, i) => {
      // Replays grouped per repro round (layer and hypothesis), so "Replay 1" is never ambiguous.
      const round = replayRound(f.repro_analysis, a.job_id);
      if (round && round !== group) out.push(`| **${round.replaceAll('|', '/')}** | |`);
      group = round;
      const ms = a.response ? measuredText(a.response, at) : 'not measured';
      out.push(`| Replay ${(a.index ?? i) + 1} | ${ms}${a.outcome === 'reproduced' ? ' (reproduced)' : ''} |`);
    });
  const limit = kind === 'slow_response' ? `; slow from ${d.slow_response_ms} ms` : '';
  out.push('', `_Grace period ${d.grace_ms} ms, checked every ${d.check_ms} ms${limit}._`);
  return out;
}

// ------------------------------------------------------------------------------------------------ which path

/** The finding's repro cause analysis when it has finished with a layer. */
function doneAnalysis(f: Finding) {
  const a = f.repro_analysis;
  return a?.status === 'done' && a.layer ? a : null;
}

/**
 * The finding as its issue shows it (docs/issue-format.md#steps-to-reproduce): the verified short path of the repro
 * cause analysis when there is one and it is no longer than the recorded path, else the recorded repro path with the
 * steps that changed nothing left out (decision F16). Flaky and unexplained results keep the recorded path.
 */
export function issueView(f: Finding): Finding {
  const trimmed = trimToStateChanges(f.repro_path);
  const a = doneAnalysis(f);
  const short = a && a.layer !== 'unexplained' && a.verified && a.short_path.length > 0 && a.short_path.length <= trimmed.length;
  return { ...f, repro_path: short ? a.short_path : trimmed };
}

const sameSteps = (x: readonly ReproStep[], y: readonly ReproStep[]) =>
  x.length === y.length && x.every((s, i) => s.instruction === y[i]!.instruction && !!s.trigger === !!y[i]!.trigger);

/** True when the issue's steps are the analysis' short path (`f` as returned by `issueView`). */
export function showsShortPath(f: Finding): boolean {
  const a = doneAnalysis(f);
  return !!a && a.layer !== 'unexplained' && a.verified && sameSteps(f.repro_path, a.short_path);
}

/** The repro layer label of a finding whose analysis has finished, else null. */
export function reproLabel(f: Finding): string | null {
  const a = doneAnalysis(f);
  return a ? REPRO_LAYER_UI[a.layer as ReproLayer].issue_label : null;
}

// ------------------------------------------------------------------------------------------------ title, labels

const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s);

/** `[S2] <Screen>: <what happens> when <action>`: one line, no ending period, ≤ 90 characters. */
export function issueTitle(f: Pick<Finding, 'title' | 'severity'>, screen: string | null = null): string {
  const what = f.title
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.。]+$/, '');
  const prefix = `[${f.severity}] ${screen && !what.toLowerCase().startsWith(screen.toLowerCase()) ? `${screen}: ` : ''}`;
  const title = `${prefix}${prefix.length > f.severity.length + 3 ? lowerFirst(what) : what}`;
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1).trimEnd()}…` : title;
}

export const severityLabel = (s: Severity) => `severity:${s}`;

/** `area:<area>` with the area lower-cased and spaces turned into dashes. */
export function areaLabel(area: string): string {
  return `area:${area
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

export function issueLabels(base: readonly string[], f: Finding | Pick<Finding, 'severity'>, area: string | null = null): string[] {
  const labels = [...base, severityLabel(f.severity)];
  if (area && areaLabel(area) !== 'area:') labels.push(areaLabel(area));
  const kindLabel = 'kind' in f ? FINDING_KIND_UI[findingKind(f)].issue_label : null;
  if (kindLabel) labels.push(kindLabel);
  if ('repro_attempts' in f) {
    const { reproduced, attempts } = reproSummary(f);
    if (attempts > 0 && reproduced === 1) labels.push(FLAKY_LABEL);
    const layer = reproLabel(f);
    if (layer) labels.push(layer);
    if (f.repro_analysis?.status === 'done' && f.repro_analysis.flaky) labels.push(FLAKY_LABEL);
  }
  return [...new Set(labels)];
}

export const SEVERITY_COLORS: Record<string, string> = {
  'severity:S1': 'b60205',
  'severity:S2': 'd93f0b',
  'severity:S3': 'fbca04',
  'severity:S4': 'c5def5',
  [FLAKY_LABEL]: 'bfd4f2',
  [INTENDED_LABEL]: 'ededed',
  'rover:repro-direct': '0e8a16',
  'rover:repro-recorded': '1d76db',
  'rover:repro-inferred': '8a63d2',
  'rover:repro-unexplained': 'e4a11b',
  'rover:performance': 'f9d0c4',
  'rover:no-reaction': 'b60205',
};

const REPRO_LABEL_MEANING: Record<string, string> = {
  'rover:repro-direct': 'Shortest repro: the map route to the screen, then the trigger',
  'rover:repro-recorded': 'Shortest repro: the recorded steps that cause the bug, then the trigger',
  'rover:repro-inferred': 'Shortest repro needs a setup step Rover inferred (a wait, a reload, ...)',
  'rover:repro-unexplained': 'Rover could not find the cause: the full recorded path is the repro',
};

export function labelDescription(name: string): string {
  if (name.startsWith('severity:')) return `Severity ${name.slice(9)}: ${SEVERITY_MEANING[name.slice(9) as Severity] ?? ''}`.trim();
  if (name.startsWith('area:')) return `App area ${name.slice(5)}`;
  if (name === FLAKY_LABEL) return 'Reproduced 1 of 3 times';
  if (name === INTENDED_LABEL) return 'Set by a human: Rover records it as a known limit and stops flagging it';
  if (REPRO_LABEL_MEANING[name]) return REPRO_LABEL_MEANING[name]!;
  const kind = Object.values(FINDING_KIND_UI).find((k) => k.issue_label === name);
  if (kind) return kind.description;
  return 'Found by Rover QA';
}

export const labelColor = (name: string) => SEVERITY_COLORS[name] ?? (name.startsWith('area:') ? '5319e7' : '4ade9b');

// ------------------------------------------------------------------------------------------------ body

/** Backslash-escape the Markdown specials in free text (pipes are left to `cell`, which every table cell goes through). */
export function mdEscape(s: string): string {
  return s.replace(/[\\`*_[\]<>#~!&]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : `\\${c}`));
}

/** A code span that holds any value: the fence is one backtick longer than the longest run inside, padded when needed. */
export function codeSpan(s: string): string {
  const v = s.replace(/\r?\n+/g, ' ');
  if (!v) return '` `';
  const run = Math.max(0, ...(v.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(run + 1);
  const space = /^[`\s]|[`\s]$/.test(v) ? ' ' : '';
  return `${fence}${space}${v}${space}${fence}`;
}

// Paired quotes only: an apostrophe inside a word (O'Neil, don't) is not a quote.
const QUOTED = /"([^"\n]{1,60})"|“([^”\n]{1,60})”|‘([^’\n]{1,60})’|(?<![\p{L}\p{N}])'([^'\n]{1,60})'(?![\p{L}\p{N}])/gu;
const TYPING = /\b(?:type|typed|types|typing|enter|entered|enters|input|fill(?:\s+in)?|paste|write|search\s+for)\s+$/i;

/**
 * An instruction as safe Markdown. Quoted labels become bold (`click "Save"` → `click **Save**`); typed values (a
 * recorded Input text, or a quoted value after "type", "enter", …) become code spans, shown exactly as typed.
 * Everything else is escaped, so `<b>`, `*`, backticks and quotes in a value never break the issue.
 */
export function boldLabels(s: string, typed: readonly string[] = []): string {
  const values = [...new Set(typed.map(maskSecrets))].filter(Boolean).sort((a, b) => b.length - a.length);
  return markdownInstruction(maskSecrets(s), values);
}

const QUOTE_PAIRS = [
  ['"', '"'],
  ['“', '”'],
  ['‘', '’'],
  ["'", "'"],
] as const;

function markdownInstruction(text: string, typed: readonly string[]): string {
  // Recorded typed values first, as a whole: they may contain quotes of their own.
  for (const t of typed) {
    const forms = [...QUOTE_PAIRS.map(([o, c]) => `${o}${t}${c}`), ...(t.length >= 4 ? [t] : [])];
    for (const form of forms) {
      const i = text.indexOf(form);
      if (i >= 0)
        return `${markdownInstruction(text.slice(0, i), typed)}${codeSpan(t)}${markdownInstruction(text.slice(i + form.length), typed)}`;
    }
  }
  let out = '';
  let last = 0;
  for (const m of text.matchAll(QUOTED)) {
    const value = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
    out += mdEscape(text.slice(last, m.index));
    if (TYPING.test(text.slice(0, m.index))) out += codeSpan(value);
    else out += value.trim() ? `**${mdEscape(value.trim())}**` : mdEscape(m[0]);
    last = m.index + m[0].length;
  }
  return out + mdEscape(text.slice(last));
}

/** Texts typed in a repro step (Input actions), so the step line shows them as code spans. */
const typedIn = (s: Finding['repro_path'][number]) =>
  (s.actions ?? []).filter((a) => a.action_type === 'Input' && a.text).map((a) => a.text!);

const sentence = (s: string) => {
  const t = s.trim();
  return t ? `${t[0]!.toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? '' : '.'}` : t;
};
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n+/g, ' ');

/** The check that confirmed the symptom: the first reproduced attempt's, else the gate's. */
function keyCheck(f: Finding) {
  return f.repro_attempts.find((a) => a.outcome === 'reproduced' && a.vision_check)?.vision_check ?? f.gate?.symptom ?? null;
}

function stepLines(f: Finding): string[] {
  if (!f.repro_path.length) return [maskSecrets(f.reported_steps)];
  return f.repro_path.map(
    (s, i) => `${i + 1}. ${sentence(boldLabels(s.instruction, typedIn(s))).replace(/\.$/, '')}${s.setup ? ' _(setup)_' : ''}`,
  );
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** One italic line under "Steps to reproduce" saying where the steps come from; null before the analysis is done. */
export function reproLine(f: Finding): string | null {
  const a = doneAnalysis(f);
  if (!a) return null;
  const label = REPRO_LAYER_UI[a.layer as ReproLayer].label;
  const cause = a.cause ? `: ${cell(mdEscape(maskSecrets(a.cause)))}` : '';
  if (showsShortPath(f))
    return `_Shortest path, reproduced on every replay (${label}${cause}): ${plural(a.short_path.length, 'step')} instead of ${a.metrics.steps_before}._`;
  if (a.layer === 'unexplained')
    return '_Cause not found: Rover could not shorten this path, so it shows every step that reproduced the bug._';
  if (a.flaky)
    return `_A ${plural(a.short_path.length, 'step')} path (${label}${cause}) reproduced only on some replays; the path above reproduced on every one._`;
  return `_Repro layer: ${label}${cause}. No shorter path than the one above._`;
}

const ROLE_MARK: Partial<Record<NonNullable<ReproStep['role']>, string>> = { cause: 'cause', setup: 'setup', trigger: 'trigger' };

/** "Full path (N steps)" (collapsed): everything Rover did up to the trigger, the steps that matter marked; null when not needed. */
export function fullPathSection(f: Finding): string[] | null {
  const a = doneAnalysis(f);
  if (!a || a.full_path.length === 0) return null;
  if (sameSteps(f.repro_path, a.full_path)) return null;
  const out = [
    '<details>',
    `<summary><b>Full path (${plural(a.full_path.length, 'step')})</b>: everything Rover did up to the trigger</summary>`,
    '',
  ];
  a.full_path.forEach((s, i) => {
    const marks = [s.role ? ROLE_MARK[s.role] : undefined, s.relevance ?? undefined].filter(Boolean).join(', ');
    const line = `${i + 1}. ${sentence(boldLabels(s.instruction, typedIn(s))).replace(/\.$/, '')}`;
    out.push(marks ? `${line} _(${marks}${s.reason ? `: ${cell(mdEscape(maskSecrets(s.reason)))}` : ''})_` : line);
  });
  out.push('', '</details>');
  return out;
}

function viewportText(env: SessionEnvironment | null): string {
  const v = env?.viewport ?? { width: 1280, height: 720, device_scale_factor: 1 };
  return `${v.width}x${v.height}`;
}

const ACTION_VERB: Record<string, string> = {
  Tap: 'tap',
  Click: 'tap',
  DoubleClick: 'double_tap',
  RightClick: 'right_tap',
  Hover: 'hover',
  Input: 'input',
  KeyboardPress: 'key',
  Scroll: 'scroll',
  DragAndDrop: 'drag',
};
const q = (s: string) => JSON.stringify(maskSecrets(s));

/** The short replay shown in the issue (Rover replay format, YAML flavour). */
export function replayYaml(f: Finding, ctx: IssueContext): string {
  const lines = [
    `start: ${ctx.environment && !ctx.environment.fresh_app ? 'current' : 'fresh'}`,
    `viewport: ${viewportText(ctx.environment)}`,
    'steps:',
  ];
  for (const s of f.repro_path) {
    const acts = s.actions ?? [];
    if (!acts.length) {
      lines.push(`  - act: ${q(s.instruction)}`);
      continue;
    }
    for (const a of acts) {
      const verb = ACTION_VERB[a.action_type] ?? 'act';
      const target = a.locate_prompt ?? s.instruction;
      if (verb === 'input') lines.push(`  - input: { target: ${q(target)}, text: ${q(a.text ?? '')} }`);
      else if (verb === 'key') lines.push(`  - key: ${q(a.key ?? a.text ?? '')}`);
      else if (verb === 'scroll') lines.push(`  - scroll: { direction: ${a.scroll?.direction ?? 'down'} }`);
      else if (verb === 'drag') lines.push(`  - drag: { from: ${q(target)}, to: ${q(a.to_locate_prompt ?? 'drop target')} }`);
      else if (verb === 'act') lines.push(`  - act: ${q(s.instruction)}`);
      else lines.push(`  - ${verb}: { target: ${q(target)} }`);
    }
  }
  lines.push(`expect_symptom: ${q(f.symptom_check)}`);
  return `${lines.join('\n')}\n`;
}

function subStepRows(f: Finding, ctx: IssueContext): string[] {
  const rows: string[] = [];
  f.repro_path.forEach((s, i) => {
    const acts = s.actions ?? [];
    acts.forEach((a, j) => {
      const point = a.center ? `(${Math.round(a.center[0])}, ${Math.round(a.center[1])})` : '';
      const to = a.to ? ` → (${Math.round(a.to[0])}, ${Math.round(a.to[1])})` : '';
      const target = a.locate_prompt != null ? mdEscape(a.locate_prompt) : a.text != null ? codeSpan(a.text) : a.key ? codeSpan(a.key) : '';
      const screen = j === acts.length - 1 && s.expected_screen_id ? ctx.screen_names.get(s.expected_screen_id) : undefined;
      const result = [screen ? `screen → ${screen}` : '', s.trigger && j === acts.length - 1 ? 'symptom' : ''].filter(Boolean).join(', ');
      rows.push(`| ${i + 1}.${j + 1} | ${a.action_type} | ${cell(maskSecrets(target))} | ${point}${to} | ${cell(result)} |`);
    });
  });
  return rows;
}

function actCheckLine(f: Finding): string {
  const v = f.gate?.act?.verification;
  if (!v) return 'Act check: no act before the symptom (seen on the screen as it was)';
  if (v.verified === true)
    return `Act check: the trigger landed on its target (verified by ${v.method}${v.retried ? ', after one retry' : ''})`;
  if (v.verified === null) return 'Act check: nothing to verify for this action (the symptom check decided)';
  return 'Act check: not verified';
}

/**
 * The issue body (docs/issue-format.md). `link(path)` turns an evidence path into a URL: `raw/<sha>/<path>` for the
 * issue, a relative path for report.md. `evidence` is `<branch>@<sha>` once the evidence is committed. `pdf` is the
 * path of the repro PDF on the evidence branch, linked at the top of the collapsed evidence.
 */
export function issueBody(
  f: Finding,
  ctx: IssueContext,
  images: readonly EvidenceImage[],
  link: (path: string) => string,
  evidence: string | null = null,
  pdf: string | null = null,
): string {
  const { reproduced, attempts } = reproSummary(f);
  const check = keyCheck(f);
  const env = ctx.environment;
  const found = [ctx.run ? `run #${ctx.run.number}` : null, ctx.persona ? `persona "${ctx.persona}"` : null, f.reported_at.slice(0, 10)]
    .filter(Boolean)
    .join(' · ');
  const where = ctx.screen ? ` on ${ctx.screen}` : '';
  const key =
    images.find((im) => im.role === 'symptom') ??
    images.find((im) => im.role === 'repro') ??
    [...images].reverse().find((im) => im.role === 'step');

  const out = [
    `**${mdEscape(sentence(`${f.title.trim().replace(/[.]+$/, '')}${where}`))}**`,
    '',
    '| | |',
    '|---|---|',
    `| Severity | ${f.severity}: ${SEVERITY_MEANING[f.severity]} |`,
    `| Screen | ${cell(ctx.screen ?? 'unknown')} |`,
    `| Reproduced | ${attempts ? `${reproduced} / ${attempts} on a fresh app` : 'not replayed'}${f.occurrences && f.occurrences > 1 ? ` · seen ${f.occurrences}×` : ''} |`,
    `| Found | ${cell(found)} |`,
    `| Build | ${env?.build_id ? `\`${env.build_id}\`` : 'unknown'} |`,
    '',
    '### Steps to reproduce',
    ...stepLines(f),
    ...(reproLine(f) ? ['', reproLine(f)!] : []),
    '',
    '### Expected',
    mdEscape(sentence(maskSecrets(f.expected))),
    '',
    '### Actual',
    mdEscape(sentence(maskSecrets(f.actual))),
  ];
  const response = responseSection(f);
  if (response) out.push('', ...response);
  if (key) out.push('', `![${cell(mdEscape(key.caption))}](${link(key.path)})`);
  const full = fullPathSection(f);
  if (full) out.push('', ...full);

  // Evidence (collapsed)
  out.push('', '<details>', '<summary><b>Evidence</b>: all screenshots and checks</summary>', '');
  if (pdf) out.push(`**[Full repro as PDF](${link(pdf)})**: a cover and one page per step, with its screenshot`, '');
  const steps = images.filter((im) => im.role === 'step');
  if (steps.length) {
    out.push('| Step | Screenshot | What Rover saw |', '|---|---|---|');
    for (const im of steps) {
      const s = f.repro_path[im.step!]!;
      const seen = (s.expected_screen_id && ctx.screen_names.get(s.expected_screen_id)) || boldLabels(s.instruction, typedIn(s));
      const mark = s.trigger ? (afterSecondClick(f, s) ? ' (symptom, after the second click)' : ' (symptom)') : '';
      out.push(`| ${im.step! + 1} | ![](${link(im.path)}) | ${cell(seen)}${mark} |`);
    }
    out.push('');
  }
  const before = images.find((im) => im.role === 'symptom_before');
  const after = images.find((im) => im.role === 'symptom');
  if (before && after)
    out.push('| Before the trigger | After |', '|---|---|', `| ![](${link(before.path)}) | ![](${link(after.path)}) |`, '');
  const timing = images.filter((im) => im.role === 'timing');
  if (timing.length)
    out.push(
      `| ${timing.map((im) => cell(mdEscape(im.caption))).join(' | ')} |`,
      `|${timing.map(() => '---|').join('')}`,
      `| ${timing.map((im) => `![](${link(im.path)})`).join(' | ')} |`,
      '',
    );
  for (const im of images.filter((x) => x.role === 'repro')) out.push(`![${cell(mdEscape(im.caption))}](${link(im.path)})`, '');
  out.push('**Checks**');
  if (check)
    out.push(
      `- Vision check${check.before_image ? ' (before vs after)' : ''}: "${cell(mdEscape(check.question))}" → **${check.answer}**${attempts ? ` (${reproduced}/${attempts})` : ''}`,
    );
  out.push(`- ${actCheckLine(f)}`);
  out.push(
    `- Duplicates: ${ctx.closest ? `none (closest: #${ctx.closest.number}, similarity ${ctx.closest.similarity.toFixed(2)})` : 'none'}`,
  );
  out.push('', '</details>', '');

  // For agents (collapsed)
  out.push('<details>', '<summary><b>For agents</b>: replay, trace and environment</summary>', '');
  const yaml = replayYaml(f, ctx).trimEnd();
  const fence = '`'.repeat(Math.max(3, ...(yaml.match(/`+/g) ?? []).map((m) => m.length + 1)));
  out.push('**Replay** (Rover replay format):', `${fence}yaml`, yaml, fence, '');
  const rows = subStepRows(f, ctx);
  if (rows.length) {
    out.push(
      `**Sub-steps** (Midscene, pixel coordinates at ${viewportText(env).replace('x', '×')}):`,
      '| # | Action | Target | Point | Result |',
      '|---|---|---|---|---|',
      ...rows,
      '',
    );
  }
  if (env) {
    out.push(
      '**Environment**',
      '| | |',
      '|---|---|',
      `| App start | ${env.fresh_app ? 'fresh' : 'not reset'}, seed \`${env.data_seed ?? 'none'}\` |`,
      `| Clock | ${env.app_clock ? `frozen ${env.app_clock.slice(0, 10)}` : 'real time'} |`,
      `| Viewport / scale | ${env.viewport.width}×${env.viewport.height} / ${env.viewport.device_scale_factor} |`,
      `| Locale | ${env.locale} |`,
      `| Vision model | ${cell(env.vision_model)} |`,
      '',
    );
  }
  const ids = [
    issueMarker(f).slice('**Ids**: '.length),
    ctx.run ? `run \`${ctx.run.id}\`` : null,
    ctx.job_id ? `job \`${ctx.job_id}\`` : null,
    `dedupe key \`${f.dedupe_key}\``,
    evidence ? `evidence \`${evidence}\`` : null,
  ].filter(Boolean);
  out.push(`**Ids**: ${ids.join(' · ')}`, '', '</details>', '', '---', FOOTER);
  return `${out.join('\n')}\n`;
}

/** The start of the Ids line: names the finding an issue was filed for (a filing retry finds its issue by it). */
export function issueMarker(f: Pick<Finding, 'id'>): string {
  return `**Ids**: finding \`${f.id}\``;
}

export function seenAgainComment(dup: Finding, count: number): string {
  return `Seen again by Rover QA (finding \`${dup.id}\`, ${count} occurrences so far): ${dup.title}`;
}
