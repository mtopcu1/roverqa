// The repro of a finding as one PDF (docs/findings.md): a cover page with the facts, then one page per step of the
// direct path with the step text above its screenshot (before and after side by side when the symptom check compared
// both), then an appendix listing the full path as text, when it is longer than the steps shown.
// Browser-safe (no Node APIs): images come in through `readImage` as Uint8Array, so the dashboard's fixture mode builds
// the same file. Its own entry point, `@roverqa/shared/repro-pdf`, keeps pdf-lib out of everything else that imports
// shared.

import { PDFDocument, type PDFFont, type PDFImage, type PDFPage, rgb, StandardFonts } from 'pdf-lib';
import type { ImageRef } from './common.js';
import type { AppendixStep, EvidenceStep } from './evidence-steps.js';
import { safeToDecode } from './image-size.js';
import type { Severity } from './model/findings.js';

export interface ReproPdfInput {
  finding: { id: string; title: string; severity: Severity; status: string };
  cover: {
    area: string | null;
    screen: string | null;
    /** e.g. "sample-app 1.4.2 · 1280×720 · en-US". */
    environment: string | null;
    /** e.g. "run #14 · persona "Impatient power user"". */
    run: string | null;
    /** The date the finding was reported (ISO timestamp). */
    date: string;
    /** Link back to the finding in the dashboard. */
    link: string | null;
    /** The GitHub issue, once filed. */
    issue: string | null;
  };
  /** The steps shown with their screenshots: the direct path (else the full path) and the symptom check. */
  steps: readonly EvidenceStep[];
  /** The full path, text only, after the steps; null or absent when the steps already are the full path. */
  appendix?: readonly AppendixStep[] | null;
  readImage: (sha256: string) => Uint8Array | null;
}

// A4 landscape: screenshots are wide.
const W = 842;
const H = 595;
const M = 40;
const INK = rgb(0.1, 0.11, 0.13);
const MUTED = rgb(0.42, 0.44, 0.48);
const RULE = rgb(0.82, 0.83, 0.86);
const FRAME = rgb(0.93, 0.94, 0.95);

/** Appendix lines per page (each line wraps to at most two lines, plus its note). */
export const APPENDIX_ROWS_PER_PAGE = 10;

/** Number of pages a PDF has: the cover, one per step, and the appendix pages. */
export const reproPdfPageCount = (steps: readonly unknown[], appendix?: readonly unknown[] | null) =>
  1 + steps.length + (appendix?.length ? Math.ceil(appendix.length / APPENDIX_ROWS_PER_PAGE) : 0);

export async function buildReproPdf(input: ReproPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const date = new Date(input.cover.date);
  doc.setTitle(`Repro: ${input.finding.title}`);
  doc.setSubject(`Finding ${input.finding.id}`);
  doc.setProducer('Rover QA');
  doc.setCreator('Rover QA');
  // Fixed dates keep the file byte-identical for the same evidence (it is cached by evidence hash).
  if (!Number.isNaN(date.getTime())) {
    doc.setCreationDate(date);
    doc.setModificationDate(date);
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const t = new Typesetter(font, bold);

  cover(doc.addPage([W, H]), t, input);
  const images = new Map<string, PDFImage | null>();
  const embed = async (img: ImageRef | null): Promise<PDFImage | null> => {
    if (!img) return null;
    const cached = images.get(img.sha256);
    if (cached !== undefined) return cached;
    const bytes = input.readImage(img.sha256);
    let out: PDFImage | null = null;
    // Never decode an image whose header is over the limits (decompression bomb): it gets the missing-image note.
    if (bytes && !safeToDecode(bytes)) {
      images.set(img.sha256, null);
      return null;
    }
    try {
      if (bytes && img.mime === 'image/png') out = await doc.embedPng(bytes);
      else if (bytes && img.mime === 'image/jpeg') out = await doc.embedJpg(bytes);
    } catch {
      out = null;
    }
    images.set(img.sha256, out);
    return out;
  };
  for (const s of input.steps) {
    const page = doc.addPage([W, H]);
    stepPage(page, t, input, s, await embed(s.image), s.before ? await embed(s.before) : null);
  }
  const appendix = input.appendix ?? [];
  for (let i = 0; i < appendix.length; i += APPENDIX_ROWS_PER_PAGE) {
    appendixPage(doc.addPage([W, H]), t, input, appendix, i);
  }
  // No object streams: page objects stay plain text, so a page count is a grep (the dashboard e2e uses that).
  return doc.save({ useObjectStreams: false });
}

function cover(page: PDFPage, t: Typesetter, input: ReproPdfInput) {
  const { finding: f, cover: c } = input;
  let y = H - M - 10;
  y = t.text(page, 'ROVER QA · REPRO', M, y, { size: 10, font: 'bold', color: MUTED });
  y -= 14;
  y = t.paragraph(page, f.title, M, y, W - 2 * M, { size: 24, font: 'bold', leading: 30 });
  y -= 16;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: RULE });
  y -= 26;
  const rows: [string, string | null][] = [
    ['Severity', f.severity],
    ['Status', f.status],
    ['Area', c.area],
    ['Screen', c.screen],
    ['Environment', c.environment],
    ['Run', c.run],
    ['Date', c.date.slice(0, 10)],
    ['Steps', String(input.steps.length)],
    ['Full path', input.appendix?.length ? `${input.appendix.length} steps, in the appendix` : null],
    ['Finding', c.link ?? f.id],
    ['Issue', c.issue],
  ];
  for (const [k, v] of rows) {
    if (!v) continue;
    t.text(page, k, M, y, { size: 11, color: MUTED });
    y = t.paragraph(page, v, M + 120, y, W - 2 * M - 120, { size: 11, leading: 15 }) - 9;
  }
  t.text(page, `Finding ${f.id}`, M, M - 10, { size: 9, color: MUTED });
}

function stepPage(page: PDFPage, t: Typesetter, input: ReproPdfInput, s: EvidenceStep, after: PDFImage | null, before: PDFImage | null) {
  const total = input.steps.length;
  let y = H - M - 4;
  const head = `Step ${s.n} of ${total}${s.attempt ? ` · attempt ${s.attempt}` : ''}${s.symptom ? ' · symptom' : ''}`;
  y = t.text(page, head, M, y, { size: 10, font: 'bold', color: MUTED });
  y -= 6;
  y = t.paragraph(page, s.action, M, y, W - 2 * M, { size: 15, font: 'bold', leading: 19, maxLines: 3 });
  for (const [k, v] of [
    ['Expected', s.expected],
    ['Actual', s.actual],
  ] as const) {
    if (!v) continue;
    y -= 2;
    t.text(page, `${k}:`, M, y, { size: 11, font: 'bold' });
    y = t.paragraph(page, v, M + 62, y, W - 2 * M - 62, { size: 11, leading: 14, maxLines: 2 });
  }
  y -= 10;
  const boxTop = y;
  const boxBottom = M;
  if (s.before) {
    const gap = 16;
    const half = (W - 2 * M - gap) / 2;
    image(page, t, before, M, boxBottom, half, boxTop - boxBottom, 'Before the trigger');
    image(page, t, after, M + half + gap, boxBottom, half, boxTop - boxBottom, 'After');
  } else {
    image(page, t, after, M, boxBottom, W - 2 * M, boxTop - boxBottom, null);
  }
  t.text(page, `${input.finding.id} · ${s.n}/${total}`, W - M - 90, M - 22, { size: 8, color: MUTED });
}

/** One appendix page: the full path from line `from`, numbered, with the analysis' marks. */
function appendixPage(page: PDFPage, t: Typesetter, input: ReproPdfInput, all: readonly AppendixStep[], from: number) {
  let y = H - M - 4;
  const head = `Appendix · Full path (${all.length} steps)${from ? ' · continued' : ''}`;
  y = t.text(page, head, M, y, { size: 10, font: 'bold', color: MUTED });
  if (!from) {
    y -= 4;
    y = t.paragraph(
      page,
      'Everything Rover did up to the trigger. The pages before show the direct path; the steps that matter for the bug are marked here.',
      M,
      y,
      W - 2 * M,
      { size: 11, leading: 14, color: MUTED, maxLines: 2 },
    );
  }
  y -= 8;
  for (const s of all.slice(from, from + APPENDIX_ROWS_PER_PAGE)) {
    t.text(page, `${s.n}.`, M, y, { size: 11, font: 'bold' });
    y = t.paragraph(page, s.action, M + 30, y, W - 2 * M - 30, { size: 11, leading: 14, maxLines: 2 });
    if (s.note) y = t.paragraph(page, s.note, M + 30, y, W - 2 * M - 30, { size: 9, leading: 12, color: MUTED, maxLines: 1 });
    y -= 4;
  }
  t.text(page, `${input.finding.id} · appendix`, W - M - 90, M - 22, { size: 8, color: MUTED });
}

/** Draws an image fitted (aspect kept) into the box, centred at the top; a framed note when there is none. */
function image(page: PDFPage, t: Typesetter, img: PDFImage | null, x: number, y: number, w: number, h: number, label: string | null) {
  let top = y + h;
  if (label) {
    t.text(page, label, x, top - 10, { size: 10, font: 'bold', color: MUTED });
    top -= 18;
  }
  const boxH = top - y;
  if (!img) {
    page.drawRectangle({ x, y: top - Math.min(boxH, 120), width: w, height: Math.min(boxH, 120), color: FRAME });
    t.text(page, 'No screenshot for this step', x + 12, top - 64, { size: 11, color: MUTED });
    return;
  }
  const scale = Math.min(w / img.width, boxH / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  const dx = x + (w - dw) / 2;
  page.drawImage(img, { x: dx, y: top - dh, width: dw, height: dh });
  page.drawRectangle({ x: dx, y: top - dh, width: dw, height: dh, borderColor: RULE, borderWidth: 0.75 });
}

interface TextOpts {
  size: number;
  font?: 'regular' | 'bold';
  color?: ReturnType<typeof rgb>;
  leading?: number;
  maxLines?: number;
}

/** Text with the standard fonts: characters outside WinAnsi become "?", lines wrap on words. */
class Typesetter {
  private readonly ok = new Map<string, boolean>();
  constructor(
    private readonly regular: PDFFont,
    private readonly boldFont: PDFFont,
  ) {}

  private font(o: TextOpts) {
    return o.font === 'bold' ? this.boldFont : this.regular;
  }

  /** Replace what the font can't encode (emoji, CJK, …). */
  clean(s: string): string {
    let out = '';
    for (const ch of s.replace(/[\r\n\t]+/g, ' ')) {
      let ok = this.ok.get(ch);
      if (ok === undefined) {
        try {
          this.regular.encodeText(ch);
          this.boldFont.encodeText(ch);
          ok = true;
        } catch {
          ok = false;
        }
        this.ok.set(ch, ok);
      }
      out += ok ? ch : '?';
    }
    return out;
  }

  /** One line at baseline `y`; returns the next baseline. */
  text(page: PDFPage, s: string, x: number, y: number, o: TextOpts): number {
    page.drawText(this.clean(s), { x, y, size: o.size, font: this.font(o), color: o.color ?? INK });
    return y - (o.leading ?? o.size * 1.3);
  }

  /** Wrapped text; returns the baseline after the last line. */
  paragraph(page: PDFPage, s: string, x: number, y: number, width: number, o: TextOpts): number {
    const lines = this.wrap(this.clean(s), width, o);
    const max = o.maxLines ?? Number.POSITIVE_INFINITY;
    const shown = lines.slice(0, max);
    if (lines.length > max) shown[shown.length - 1] = `${(shown.at(-1) ?? '').replace(/\s*\S{0,3}$/, '')}…`;
    for (const line of shown) y = this.text(page, line, x, y, o);
    return y;
  }

  private wrap(s: string, width: number, o: TextOpts): string[] {
    const font = this.font(o);
    const fits = (x: string) => font.widthOfTextAtSize(x, o.size) <= width;
    const lines: string[] = [];
    let line = '';
    for (const word of s.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (fits(next)) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      // A single word wider than the line: hard-break it.
      let w = word;
      while (!fits(w) && w.length > 1) {
        let i = w.length - 1;
        while (i > 1 && !fits(w.slice(0, i))) i--;
        lines.push(w.slice(0, i));
        w = w.slice(i);
      }
      line = w;
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }
}
