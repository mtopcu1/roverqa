// Files confirmed findings: commit the evidence to the evidence branch, then open an issue that links to it with
// raw/<commit-sha>/<path> images. Also posts throttled "seen again" comments for duplicates of filed findings.
import type { Finding, FindingsPolicy, ProjectConfig } from '@roverqa/shared';
import { ControlError } from '../util/errors.js';
import { type FetchLike, GitHubClient } from './client.js';
import { withGitHubErrors } from './errors.js';
import {
  buildEvidence,
  emptyContext,
  type IssueContext,
  issueBody,
  issueLabels,
  issueTitle,
  labelColor,
  labelDescription,
  seenAgainComment,
} from './evidence.js';

type IssueLink = NonNullable<Finding['issue']>;

export interface FilerDeps {
  /** Resolve a SecretRef (env:NAME / secret:NAME) to its value at the point of use; null if unset. */
  resolveSecret: (ref: string) => string | null;
  readBlob: (sha: string) => Buffer | null;
  fetch?: FetchLike;
  apiBase?: string;
  now: () => Date;
  /** The repro PDF (repro-pdf-service.ts), committed with the evidence and linked in the issue. */
  reproPdf?: (f: Finding) => Promise<{ bytes: Uint8Array }>;
}

export class IssueFiler {
  constructor(private readonly d: FilerDeps) {}

  private client(project: ProjectConfig): GitHubClient {
    const gh = project.github;
    if (!gh) throw new ControlError('unavailable', `project ${project.id} has no GitHub target configured`);
    const token = this.d.resolveSecret(gh.token_ref);
    if (!token) throw new ControlError('unavailable', `GitHub token ${gh.token_ref} is not set`);
    return new GitHubClient(token, gh.repo, this.d.fetch, this.d.apiBase);
  }

  /** Throws a ControlError with a readable message when GitHub refuses (see errors.ts). */
  async file(project: ProjectConfig, f: Finding, note: string | null, ctx: IssueContext = emptyContext()): Promise<IssueLink> {
    const client = this.client(project);
    return withGitHubErrors(client.repo, () => this.fileWith(client, project, f, note, ctx));
  }

  private async fileWith(
    client: GitHubClient,
    project: ProjectConfig,
    f: Finding,
    note: string | null,
    ctx: IssueContext,
  ): Promise<IssueLink> {
    const gh = project.github!;
    const ev = buildEvidence(f, this.d.readBlob, ctx, { pdf: await this.pdf(f) });
    const sha = await client.commitFiles(gh.evidence_branch, ev.files, `rover: evidence for ${f.id}\n\n${f.title}`);
    const body = issueBody(f, ctx, ev.images, (p) => client.rawUrl(sha, p), `${gh.evidence_branch}@${sha.slice(0, 12)}`, ev.pdf);
    const labels = issueLabels(gh.labels, f, ctx.area);
    await client.ensureLabels(labels.map((name) => ({ name, color: labelColor(name), description: labelDescription(name) })));
    const issue = await client.createIssue({
      title: issueTitle(f, ctx.screen),
      body: note ? body.replace('\n<details>', `\n> ${note.replace(/\n/g, '\n> ')}\n\n<details>`) : body,
      labels,
    });
    return {
      repo: gh.repo,
      number: issue.number,
      url: issue.html_url,
      evidence_commit_sha: sha,
      evidence_paths: ev.files.map((x) => x.path),
      seen_again_count: 0,
      last_seen_again_comment_at: null,
    };
  }

  /** The repro PDF, or null when it can't be built: the issue is filed without it rather than not at all. */
  private async pdf(f: Finding): Promise<Uint8Array | null> {
    if (!this.d.reproPdf) return null;
    try {
      return (await this.d.reproPdf(f)).bytes;
    } catch {
      return null;
    }
  }

  /** Throws `unavailable` when the project has no GitHub target or its token is not set. */
  assertReady(project: ProjectConfig): void {
    this.client(project);
  }

  /** Current state and labels of the finding's issue. */
  async issueState(project: ProjectConfig, issue: number): Promise<{ state: 'open' | 'closed'; labels: string[] }> {
    const client = this.client(project);
    return withGitHubErrors(client.repo, () => client.getIssue(issue));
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
