// "Steps to reproduce" as a vertical list (docs/findings.md): one row per step with its number, the action, expected /
// actual where present, and the screenshot as a large preview. Before/after pairs sit side by side on wide screens.
// A click on a preview opens the shared image viewer (components/viewer); each preview has a download link for the
// original file. Optional per-step decorations (repro cause analysis marks) and folds (runs of steps hidden behind a
// toggle) keep this component free of repro knowledge: components/repro builds them.
import { type EvidenceStep, evidenceFileName, type ImageRef } from '@roverqa/shared';
import { Fragment, type ReactNode, useState } from 'react';
import { DownloadIcon, ExpandIcon } from '../viewer/icons.js';
import { Viewer, type ViewerImage, type ViewerSlide } from '../viewer/Viewer.js';
import './evidence.css';

interface Shot {
  key: string;
  step: EvidenceStep;
  image: ImageRef;
  before: boolean;
}

/** Counter text, e.g. "Step 3 of 9 · attempt 2" (or "· before the trigger"). */
export function stepCounter(s: EvidenceStep, total: number, before = false): string {
  const parts = [`Step ${s.n} of ${total}`];
  if (before) parts.push('before the trigger');
  else if (s.attempt) parts.push(`attempt ${s.attempt}`);
  return parts.join(' · ');
}

/** The viewer's slides in viewing order: per step, before then after. */
export function evidenceSlides(
  findingId: string,
  steps: readonly EvidenceStep[],
  url: (sha256: string) => string,
): { slides: (ViewerSlide & { image: ViewerImage & { download: { href: string; name: string } } })[]; shots: Shot[] } {
  const shots: Shot[] = steps.flatMap((s) => [
    ...(s.before ? [{ key: `${s.n}-before`, step: s, image: s.before, before: true }] : []),
    ...(s.image ? [{ key: `${s.n}`, step: s, image: s.image, before: false }] : []),
  ]);
  const slides = shots.map((x) => ({
    key: x.key,
    counter: stepCounter(x.step, steps.length, x.before),
    caption: x.step.action,
    meta: x.before ? 'Before the trigger' : x.step.actual ? `Actual: ${x.step.actual}` : undefined,
    image: {
      src: url(x.image.sha256),
      alt: `${x.before ? 'Before' : 'Screenshot after'} step ${x.step.n}: ${x.step.action}`,
      width: x.image.width,
      height: x.image.height,
      download: { href: url(x.image.sha256), name: evidenceFileName(findingId, x.step.n, x.image.mime, x.before) },
    },
  }));
  return { slides, shots };
}

/** Extra content and look for one step row. */
export interface StepDecoration {
  /** Added to the row's class list (e.g. `relevant`, `quiet`). */
  className?: string;
  /** Shown above the action (badges). */
  head?: ReactNode;
  /** Shown under the action (a reason line). */
  note?: ReactNode;
  /** Data attributes for tests. */
  data?: Record<`data-${string}`, string>;
}

/** A run of steps (indexes into `steps`, inclusive) that can be hidden behind one toggle row. */
export interface StepFold {
  start: number;
  end: number;
  /** Toggle text, e.g. "4 steps not needed for the bug". */
  label: string;
}

export function EvidenceSteps({
  findingId,
  steps,
  url,
  decorate,
  folds = [],
  foldedByDefault = false,
}: {
  findingId: string;
  steps: readonly EvidenceStep[];
  /** URL of an image by its sha256. */
  url: (sha256: string) => string;
  decorate?: (s: EvidenceStep, index: number) => StepDecoration | null | undefined;
  folds?: readonly StepFold[];
  foldedByDefault?: boolean;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [folded, setFolded] = useState<ReadonlySet<number>>(() => new Set(foldedByDefault ? folds.map((f) => f.start) : []));
  const { slides, shots } = evidenceSlides(findingId, steps, url);
  const indexOf = (s: EvidenceStep, before: boolean) => shots.findIndex((x) => x.step === s && x.before === before);
  const foldAt = new Map(folds.map((f) => [f.start, f]));
  const hidden = (i: number) => folds.some((f) => folded.has(f.start) && i >= f.start && i <= f.end);
  const toggle = (start: number) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(start)) next.delete(start);
      else next.add(start);
      return next;
    });

  return (
    <>
      <ol className="evidence-steps" data-testid="evidence-steps">
        {steps.map((s, i) => {
          const pair = !!(s.before && s.image);
          const d = decorate?.(s, i) ?? null;
          const fold = foldAt.get(i);
          const isFolded = fold ? folded.has(fold.start) : false;
          const foldId = fold ? `fold-${findingId}-${fold.start}` : undefined;
          return (
            <Fragment key={s.n}>
              {fold && (
                <li className="evidence-fold" data-testid="evidence-fold">
                  <button
                    type="button"
                    className="evidence-fold-toggle"
                    aria-expanded={!isFolded}
                    aria-controls={foldId}
                    onClick={() => toggle(fold.start)}
                  >
                    <span className="caret" aria-hidden="true">
                      {isFolded ? '▸' : '▾'}
                    </span>
                    {isFolded ? `Show ${fold.label}` : `Hide ${fold.label}`}
                    <span className="muted">
                      {' '}
                      · steps {steps[fold.start]!.n}–{steps[fold.end]!.n}
                    </span>
                  </button>
                </li>
              )}
              {!hidden(i) && (
                <li
                  id={fold ? foldId : undefined}
                  className={`evidence-step ${s.symptom ? 'symptom' : ''} ${d?.className ?? ''}`}
                  data-testid="evidence-step"
                  {...d?.data}
                >
                  <div className="evidence-num" aria-hidden="true">
                    {s.n}
                  </div>
                  <div className="evidence-body">
                    {d?.head && <div className="evidence-marks">{d.head}</div>}
                    <div className="evidence-action">
                      <span className="sr-only">Step {s.n}: </span>
                      {s.action}
                    </div>
                    {d?.note && <div className="evidence-note">{d.note}</div>}
                    {(s.expected || s.actual) && (
                      <dl className="evidence-ea">
                        {s.expected && (
                          <>
                            <dt>Expected</dt>
                            <dd>{s.expected}</dd>
                          </>
                        )}
                        {s.actual && (
                          <>
                            <dt>Actual</dt>
                            <dd className="c-danger">{s.actual}</dd>
                          </>
                        )}
                      </dl>
                    )}
                    <div className={`evidence-shots ${pair ? 'pair' : ''}`}>
                      {s.before && (
                        <Preview
                          label={pair ? 'Before the trigger' : null}
                          item={slides[indexOf(s, true)]!.image}
                          image={s.before}
                          onOpen={() => setOpen(indexOf(s, true))}
                        />
                      )}
                      {s.image ? (
                        <Preview
                          label={pair ? 'After' : null}
                          item={slides[indexOf(s, false)]!.image}
                          image={s.image}
                          onOpen={() => setOpen(indexOf(s, false))}
                        />
                      ) : (
                        <div className="evidence-noshot muted">No screenshot for this step</div>
                      )}
                    </div>
                  </div>
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
      {open !== null && (
        <Viewer slides={slides} index={open} onIndex={setOpen} onClose={() => setOpen(null)} label="Evidence screenshots" />
      )}
    </>
  );
}

function Preview({
  label,
  item,
  image,
  onOpen,
}: {
  label: string | null;
  item: ViewerImage & { download: { href: string; name: string } };
  image: ImageRef;
  onOpen: () => void;
}) {
  return (
    <figure className="evidence-shot">
      {label && <figcaption className="evidence-shot-label">{label}</figcaption>}
      <div className="evidence-frame">
        <button type="button" className="evidence-open" onClick={onOpen} data-testid="evidence-preview" title="Open the image viewer">
          <img src={item.src} alt={item.alt} width={image.width} height={image.height} loading="lazy" decoding="async" />
          <span className="evidence-zoom" aria-hidden="true">
            <ExpandIcon size={14} />
          </span>
        </button>
        <a
          className="evidence-download"
          href={item.download.href}
          download={item.download.name}
          title={`Download ${item.download.name}`}
          data-testid="evidence-download"
        >
          <DownloadIcon size={14} />
          <span className="sr-only">Download {item.download.name}</span>
        </a>
      </div>
    </figure>
  );
}
