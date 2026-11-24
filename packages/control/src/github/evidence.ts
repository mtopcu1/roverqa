// Evidence bundle and issue text for a confirmed finding. Pure functions: blobs come in through `readBlob`, the
// GitHub calls live in client.ts / filer.ts. Layout on the evidence branch:
//
//   rover/<finding_id>/report.md        short markdown report
//   rover/<finding_id>/replay.json      the repro path in Rover's replay format
//   rover/<finding_id>/symptom.png      the image the gate's symptom check looked at (often a crop)
//   rover/<finding_id>/repro-<n>.png    the symptom check image of each reproduced attempt
//   rover/<finding_id>/steps/<nn>.png   the recorded screenshot after each repro step
import type { Finding } from '@roverqa/shared';
import type { EvidenceFile } from './client.js';

/** Recorded step screenshots committed at most (the last ones, nearest the symptom). */
export const MAX_STEP_SHOTS = 12;
export const REPLAY_FORMAT = 'roverqa-replay/1';

export interface EvidencePlan {
  files: EvidenceFile[];
  /** Image paths with captions, in display order. */
  images: { path: string; caption: string }[];
}

const pad = (n: number) => String(n).padStart(2, '0');

export function evidenceDir(f: Pick<Finding, 'id'>): string {
  return `rover/${f.id}`;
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

export function buildEvidence(f: Finding, readBlob: (sha: string) => Buffer | null): EvidencePlan {
  const dir = evidenceDir(f);
  const files: EvidenceFile[] = [];
  const images: EvidencePlan['images'] = [];
  const addImage = (sha: string, path: string, caption: string) => {
    const b = readBlob(sha);
    if (!b) return;
    if (!files.some((x) => x.path === path)) files.push({ path, content: b });
    images.push({ path, caption });
  };
  if (f.gate?.symptom) addImage(f.gate.symptom.image.sha256, `${dir}/symptom.png`, `Symptom check: ${f.gate.symptom.question}`);
  f.repro_attempts
    .filter((a) => a.outcome === 'reproduced' && a.vision_check)
    .slice(0, 3)
    .forEach((a, i) => {
      addImage(
        a.vision_check!.image.sha256,
        `${dir}/repro-${i + 1}.png`,
        `Repro attempt ${(a.index ?? i) + 1}: ${a.vision_check!.explanation}`,
      );
    });
  const withShots = f.repro_path.map((s, i) => ({ s, i })).filter(({ s }) => s.expected_after);
  for (const { s, i } of withShots.slice(-MAX_STEP_SHOTS))
    addImage(s.expected_after!.sha256, `${dir}/steps/${pad(i + 1)}.png`, `After step ${i + 1}: ${s.instruction}`);
  files.push({ path: `${dir}/replay.json`, content: Buffer.from(replayScript(f)) });
  files.push({
    path: `${dir}/report.md`,
    content: Buffer.from(
      reportMarkdown(
        f,
        images.map((x) => ({ ...x, url: x.path.slice(dir.length + 1) })),
      ),
    ),
  });
  return { files, images };
}

/** Markdown shared by report.md (relative links) and the issue body (raw/<sha>/ links). */
export function reportMarkdown(f: Finding, images: { url: string; caption: string }[], links: { replay?: string } = {}): string {
  const { reproduced, attempts } = reproSummary(f);
  const steps = f.repro_path.length
    ? f.repro_path.map((s, i) => `${i + 1}. ${s.instruction}${s.trigger ? ' ← symptom appears' : ''}`).join('\n')
    : f.reported_steps;
  const check = f.repro_attempts.find((a) => a.outcome === 'reproduced')?.vision_check ?? f.gate?.symptom ?? null;
  const lines = [
    `**Severity:** ${f.severity} · **Reproduced:** ${reproduced}/${attempts} attempts on a fresh app${f.occurrences && f.occurrences > 1 ? ` · **Seen:** ${f.occurrences}×` : ''}`,
    '',
    '## Steps to reproduce',
    'Start from a fresh app (seeded data), then:',
    '',
    steps,
    '',
    '## Expected',
    f.expected,
    '',
    '## Actual',
    f.actual,
  ];
  if (check) lines.push('', '## Vision check', `> ${check.question}`, '', `**${check.answer}**: ${check.explanation}`);
  if (images.length) {
    lines.push('', '## Screenshots');
    for (const im of images) lines.push('', `**${im.caption}**`, '', `![${im.caption}](${im.url})`);
  }
  lines.push('', '---', `Reported by Rover QA, finding \`${f.id}\`.${links.replay ? ` Replay: [replay.json](${links.replay})` : ''}`);
  return `${lines.join('\n')}\n`;
}

export function issueTitle(f: Pick<Finding, 'title'>): string {
  return f.title.length > 120 ? `${f.title.slice(0, 117)}...` : f.title;
}

export function issueLabels(base: readonly string[], f: Pick<Finding, 'severity'>): string[] {
  return [...new Set([...base, f.severity])];
}

export const SEVERITY_COLORS: Record<string, string> = { S1: 'b60205', S2: 'd93f0b', S3: 'fbca04', S4: 'c5def5' };

export function seenAgainComment(dup: Finding, count: number): string {
  return `Seen again by Rover QA (finding \`${dup.id}\`, ${count} occurrences so far): ${dup.title}`;
}
