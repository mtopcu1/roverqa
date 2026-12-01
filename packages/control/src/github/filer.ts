// Files confirmed findings: commit the evidence to the evidence branch, then open an issue that links to it with
// raw/<commit-sha>/<path> images. Also posts throttled "seen again" comments for duplicates of filed findings.
import type { Finding, FindingsPolicy, ProjectConfig } from '@roverqa/shared';
import { type VerificationReport, verificationReport } from '../findings/verification-report.js';
import { ControlError } from '../util/errors.js';
import type { GitHubClient } from './client.js';
import { noGitHubRepo, withGitHubErrors } from './errors.js';
import {
  buildEvidence,
  emptyContext,
  GITHUB_BODY_LIMIT,
  type IssueContext,
  issueBody,
  issueLabels,
  issueMarker,
  issueTitle,
  issueView,
  labelColor,
  labelDescription,
  maskFinding,
  maskSecrets,
  REPRO_LABELS,
  reproLabel,
  seenAgainComment,
  showsShortPath,
} from './evidence.js';
import type { GitHubTokenProvider } from './token.js';

type IssueLink = NonNullable<Finding['issue']>;

export interface FilerDeps {
  /** GitHub access for the project's repo (control: the `GitHubTokenProvider`, which resolves the token per request). */
  github: Pick<GitHubTokenProvider, 'client' | 'forTarget'>;
  readBlob: (sha: string) => Buffer | null;
  now: () => Date;
  /** The repro PDF (repro-pdf-service.ts), committed with the evidence and linked in the issue. */
  reproPdf?: (f: Finding, report: VerificationReport) => Promise<{ bytes: Uint8Array }>;
}

/** The context with the report the issue is built from: the given one, else read from the stored finding. */
const withReport = (f: Finding, ctx: IssueContext): IssueContext & { report: VerificationReport } => ({
  ...ctx,
  report: ctx.report ?? verificationReport(f),
});

export class IssueFiler {
  constructor(private readonly d: FilerDeps) {}

  private client(project: ProjectConfig): GitHubClient {
    const gh = project.github;
    if (!gh) throw noGitHubRepo();
    return this.d.github.client(gh);
  }

  /**
   * Commit the evidence and open the issue. `f` is the finding as stored: the issue shows `issueView(f)` (the verified
   * short path when the repro cause analysis found one, else the recorded path without no-op steps). Throws a
   * ControlError with a readable message when GitHub refuses (see errors.ts).
   */
  async file(project: ProjectConfig, f: Finding, note: string | null, ctx: IssueContext = emptyContext()): Promise<IssueLink> {
    const client = this.client(project);
    return withGitHubErrors(client.repo, () => this.fileWith(client, project, f, note, ctx));
  }

  private async fileWith(
    client: GitHubClient,
    project: ProjectConfig,
    f: Finding,
    note: string | null,
    given: IssueContext,
  ): Promise<IssueLink> {
    const gh = project.github!;
    // One report for the steps, the counts, the labels and the PDF: the engine's when the caller passed it.
    const ctx = withReport(f, given);
    const shown = maskFinding(issueView(f, ctx.report));
    const { sha, body, files } = await this.evidence(project, client, shown, ctx, `rover: evidence for ${f.id}\n\n${shown.title}`, note);
    const labels = issueLabels(gh.labels, shown, ctx.area, ctx.report);
    await client.ensureLabels(labels.map((name) => ({ name, color: labelColor(name), description: labelDescription(name) })));
    // A retry after a lost answer (a gateway timeout after GitHub created the issue) finds that issue and brings it up
    // to date instead of opening a second one.
    const existing = await client.findRecentIssue(issueMarker(f));
    if (existing) await client.updateIssue(existing.number, { body, labels });
    const issue = existing ?? (await client.createIssue({ title: issueTitle(shown, ctx.screen), body, labels }));
    return {
      repo: gh.repo,
      number: issue.number,
      url: issue.html_url,
      evidence_commit_sha: sha,
      evidence_paths: files,
      seen_again_count: 0,
      last_seen_again_comment_at: null,
    };
  }

  /**
   * Commit the evidence and build the issue body (with the filing note) that links to it. The body is measured before
   * the commit, so a body GitHub would refuse fails without leaving an evidence commit behind on every retry.
   */
  private async evidence(
    project: ProjectConfig,
    client: GitHubClient,
    shown: Finding,
    ctx: IssueContext & { report: VerificationReport },
    message: string,
    note: string | null,
  ) {
    const gh = project.github!;
    const ev = buildEvidence(shown, this.d.readBlob, ctx, { pdf: await this.pdf(shown, ctx.report) });
    const body = (sha: string) =>
      withNote(
        issueBody(shown, ctx, ev.images, (p) => client.rawUrl(sha, p), `${gh.evidence_branch}@${sha.slice(0, 12)}`, ev.pdf),
        note,
      );
    // Any commit sha is 40 characters: the length before the commit is the length after.
    const length = body('0'.repeat(40)).length;
    if (length > GITHUB_BODY_LIMIT) throw tooLong(length, note);
    const sha = await client.commitFiles(gh.evidence_branch, ev.files, message);
    return { sha, body: body(sha), files: ev.files.map((x) => x.path) };
  }

  /**
   * The repro cause analysis of a filed finding finished (docs/issue-format.md#when-rover-updates-an-issue). A
   * verified shorter path rewrites the same issue's body in the same format (new evidence commit, the filing note kept)
   * and says so in one comment; any result sets the `rover:repro-*` label. Labels people added stay. Returns the
   * updated issue link, or null when there was nothing to change. GitHub errors are readable, as for `file`.
   */
  async updateRepro(project: ProjectConfig, f: Finding, ctx: IssueContext = emptyContext()): Promise<IssueLink | null> {
    const link = f.issue;
    const layer = reproLabel(f);
    if (!link || !layer) return null;
    const client = this.client(project);
    return withGitHubErrors(client.repo, () => this.updateReproWith(client, project, f, link, layer, ctx));
  }

  private async updateReproWith(
    client: GitHubClient,
    project: ProjectConfig,
    f: Finding,
    link: IssueLink,
    layer: string,
    given: IssueContext,
  ): Promise<IssueLink | null> {
    const ctx = withReport(f, given);
    const shown = maskFinding(issueView(f, ctx.report));
    const current = await client.getIssue(link.number);
    // Our labels for this finding now, plus every label already on the issue except an older repro layer.
    const ours = issueLabels(project.github!.labels, shown, ctx.area, ctx.report);
    const labels = [...new Set([...current.labels.filter((l) => !REPRO_LABELS.includes(l) || l === layer), ...ours])];
    await client.ensureLabels(
      ours
        .filter((l) => !current.labels.includes(l))
        .map((name) => ({ name, color: labelColor(name), description: labelDescription(name) })),
    );
    if (!showsShortPath(shown)) {
      const same = labels.length === current.labels.length && labels.every((l) => current.labels.includes(l));
      if (!same) await client.updateIssue(link.number, { body: current.body, labels });
      return null;
    }
    const { sha, body, files } = await this.evidence(
      project,
      client,
      shown,
      ctx,
      `rover: shorter repro path for ${f.id}\n\n${shown.title}`,
      filingNote(current.body),
    );
    await client.updateIssue(link.number, { body, labels });
    const a = shown.repro_analysis!;
    await client.comment(
      link.number,
      `Rover found a shorter path that reproduces this bug on every replay: ${a.short_path.length} steps instead of ${a.metrics.steps_before}. ` +
        'The steps to reproduce above are updated; the full path is under "Full path".',
    );
    return { ...link, evidence_commit_sha: sha, evidence_paths: files };
  }

  /** The repro PDF, or null when it can't be built: the issue is filed without it rather than not at all. */
  private async pdf(f: Finding, report: VerificationReport): Promise<Uint8Array | null> {
    if (!this.d.reproPdf) return null;
    try {
      return (await this.d.reproPdf(f, report)).bytes;
    } catch {
      return null;
    }
  }

  /** Throws `unavailable` when the project has no GitHub target or no credentials for it. */
  async assertReady(project: ProjectConfig): Promise<void> {
    if (!project.github) throw noGitHubRepo();
    await this.d.github.forTarget(project.github);
  }

  /** Current state and labels of the finding's issue. */
  async issueState(project: ProjectConfig, issue: number): Promise<{ state: 'open' | 'closed'; labels: string[] }> {
    const client = this.client(project);
    const { state, labels } = await withGitHubErrors(client.repo, () => client.getIssue(issue));
    return { state, labels };
  }

  /**
   * A duplicate of a filed finding: count it, and comment on the issue at most once per throttle window.
   * Returns the updated issue link.
   */
  async seenAgain(project: ProjectConfig, original: Finding, dup: Finding, policy: FindingsPolicy): Promise<IssueLink | null> {
    const issue = original.issue;
    if (!issue) return null;
    const now = this.d.now();
    const next: IssueLink = { ...issue, seen_again_count: issue.seen_again_count + 1 };
    const last = issue.last_seen_again_comment_at ? Date.parse(issue.last_seen_again_comment_at) : null;
    if (last === null || now.getTime() - last >= policy.seen_again_throttle_hours * 3_600_000) {
      const client = this.client(project);
      await withGitHubErrors(client.repo, () => client.comment(issue.number, seenAgainComment(dup, (original.occurrences ?? 1) + 1)));
      next.last_seen_again_comment_at = now.toISOString();
    }
    return next;
  }
}

/** A body GitHub would refuse even shortened: the filing note is what makes it too long, or the finding itself. */
function tooLong(length: number, note: string | null): ControlError {
  const over = length - GITHUB_BODY_LIMIT;
  const fix =
    note && note.length > over
      ? `shorten the note to ${note.length - over} characters or fewer, then retry`
      : 'download the repro PDF from the finding and file the issue by hand';
  return new ControlError(
    'bad_request',
    `The issue text is too long for a GitHub issue (${length} characters, GitHub takes ${GITHUB_BODY_LIMIT}): ${fix}`,
  );
}

/** The filing note goes as a quote right above the first collapsed section, masked like the rest of the issue. */
export function withNote(body: string, note: string | null): string {
  return note ? body.replace('\n<details>', `\n> ${maskSecrets(note).replace(/\n/g, '\n> ')}\n\n<details>`) : body;
}

/**
 * The note a person added when filing, read back from the issue body (the quote right above the first `<details>`):
 * the `> ` lines that end the head, after a blank line. Read line by line, not with one regex: the body is anyone's
 * text, and a regex over a run of `> ` backtracks exponentially.
 */
export function filingNote(body: string): string | null {
  const lines = (body.split('\n<details>')[0] ?? '').split('\n');
  const line = (i: number) => lines[i] ?? '';
  let end = lines.length;
  while (end > 0 && !line(end - 1).trim()) end--;
  let start = end;
  while (start > 0 && line(start - 1).startsWith('> ')) start--;
  // A blank line right before the quote, and a line break before that blank line.
  if (start === end || start < 2 || line(start - 1) !== '') return null;
  return lines
    .slice(start, end)
    .map((l) => l.slice(2))
    .join('\n')
    .trimEnd();
}
