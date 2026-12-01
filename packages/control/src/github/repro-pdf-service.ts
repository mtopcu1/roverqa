// Builds the repro PDF of a finding from the database (docs/findings.md): the same steps the issue shows (the
// verification report's path: the verified short path, else the recorded repro path without the steps that changed
// nothing, with the screenshots of the latest repro session, else the recorded ones, else the map's thumbnails), the
// full path in an appendix when it is longer, and the facts from the issue context on the cover. Cached in memory by evidence hash: the same evidence gives the same bytes.
import { createHash } from 'node:crypto';
import { evidenceSteps, type Finding, fullPathAppendix, type ImageRef, type ProjectConfig } from '@roverqa/shared';
import { buildReproPdf, type ReproPdfInput, reproPdfPageCount } from '@roverqa/shared/repro-pdf';
import type { Db } from '../db/migrate.js';
import { issueContext } from '../findings/issue-context.js';
import { type VerificationReport, verificationReport } from '../findings/verification-report.js';
import { all, one, type RowOf } from '../store/rows.js';
import { maskFinding } from './evidence.js';

/** PDFs kept in memory (the newest; each is a few hundred KB to a few MB). */
export const PDF_CACHE_SIZE = 16;
/** Bump when the layout changes, so cached files are rebuilt. */
const LAYOUT_VERSION = 2;

export interface ReproPdfDeps {
  db: Db;
  readBlob: (sha256: string) => Buffer | null;
  project: (id: string) => ProjectConfig;
  publicUrl: () => string;
  /** The verification engine's report of a finding (VerificationEngine.report); read from the finding when absent. */
  report?: (f: Finding) => VerificationReport;
}

export interface ReproPdf {
  bytes: Uint8Array;
  /** Hash of everything on the pages (texts and image hashes): the cache key and the HTTP ETag. */
  hash: string;
  pages: number;
}

export class ReproPdfService {
  private readonly cache = new Map<string, Uint8Array>();
  /** Builds counted, for tests of the cache. */
  builds = 0;

  constructor(private readonly d: ReproPdfDeps) {}

  /**
   * Everything on the pages except the image bytes. Built from the masked finding: the PDF is downloaded and committed
   * with the issue evidence, so it names no credential (evidence.ts `maskFinding`). `given` is the report the issue
   * was built from, so both show the same steps.
   */
  input(stored: Finding, given?: VerificationReport): Omit<ReproPdfInput, 'readImage'> {
    const f = maskFinding(stored);
    const report = given ?? this.d.report?.(stored) ?? verificationReport(stored);
    const ctx = issueContext(this.d.db, this.d.project(f.project_id), f);
    const env = ctx.environment;
    const environment = env ? [env.build_id, `${env.viewport.width}×${env.viewport.height}`, env.locale].filter(Boolean).join(' · ') : null;
    const shown = report.path;
    const thumbs = this.thumbs([...shown, ...f.repro_path]);
    const run = [ctx.run ? `run #${ctx.run.number}` : null, ctx.persona ? `persona "${ctx.persona}"` : null].filter(Boolean).join(' · ');
    return {
      finding: { id: f.id, title: f.title, severity: f.severity, status: f.status },
      cover: {
        area: ctx.area,
        screen: ctx.screen,
        environment,
        run: run || null,
        date: f.reported_at,
        link: `${this.d.publicUrl().replace(/\/+$/, '')}/findings/${f.id}`,
        issue: f.issue?.url ?? null,
      },
      // Live repro screenshots line up with the recorded repro path only: each shown step takes its recorded one's.
      steps: evidenceSteps(
        { ...f, repro_path: shown },
        { ...(report.recorded ? { sessionShots: this.shotsFor(f, report.recorded) } : {}), screenThumb: (id) => thumbs.get(id) ?? null },
      ),
      appendix: fullPathAppendix({ repro_path: report.fullPath ?? [], repro_analysis: null }, shown),
    };
  }

  hash(input: Omit<ReproPdfInput, 'readImage'>): string {
    return createHash('sha256')
      .update(JSON.stringify({ v: LAYOUT_VERSION, ...input }))
      .digest('hex');
  }

  async render(f: Finding, report?: VerificationReport): Promise<ReproPdf> {
    const input = this.input(f, report);
    const hash = this.hash(input);
    const pages = reproPdfPageCount(input.steps, input.appendix);
    const hit = this.cache.get(hash);
    if (hit) {
      // Refresh its place in the LRU order.
      this.cache.delete(hash);
      this.cache.set(hash, hit);
      return { bytes: hit, hash, pages };
    }
    this.builds++;
    const bytes = await buildReproPdf({ ...input, readImage: (sha) => this.d.readBlob(sha) });
    this.cache.set(hash, bytes);
    while (this.cache.size > PDF_CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
    return { bytes, hash, pages };
  }

  /** Screenshot after each act step (not `look`) of the latest repro attempt's first session. */
  /** The live screenshot of each shown step, by its index in the recorded repro path. */
  private shotsFor(f: Finding, recorded: readonly number[]): (ImageRef | null)[] {
    const shots = this.sessionShots(f);
    return recorded.map((i) => shots[i] ?? null);
  }

  private sessionShots(f: Finding): (ImageRef | null)[] {
    const last = f.repro_attempts.at(-1);
    if (!last) return [];
    const session = one<Pick<RowOf<'sessions'>, 'id'>>(
      this.d.db,
      'SELECT id FROM sessions WHERE job_id = ? ORDER BY idx LIMIT 1',
      last.job_id,
    );
    if (!session) return [];
    return all<Pick<RowOf<'steps'>, 'tool' | 'screenshot_after_json'>>(
      this.d.db,
      'SELECT tool, screenshot_after_json FROM steps WHERE session_id = ? ORDER BY seq',
      session.id,
    )
      .filter((r) => r.tool !== 'look')
      .map((r) => (r.screenshot_after_json ? (JSON.parse(r.screenshot_after_json) as ImageRef) : null));
  }

  private thumbs(path: Finding['repro_path']): Map<string, ImageRef> {
    const ids = [...new Set(path.map((p) => p.expected_screen_id).filter((x): x is string => !!x))];
    if (!ids.length) return new Map();
    const rows = all<Pick<RowOf<'screens'>, 'id' | 'thumbnail_json'>>(
      this.d.db,
      `SELECT id, thumbnail_json FROM screens WHERE id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    );
    return new Map(
      rows
        .filter((r): r is { id: string; thumbnail_json: string } => !!r.thumbnail_json)
        .map((r) => [r.id as string, JSON.parse(r.thumbnail_json) as ImageRef]),
    );
  }
}
