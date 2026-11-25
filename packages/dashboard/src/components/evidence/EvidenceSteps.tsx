// "Steps to reproduce" as a vertical list (docs/findings.md): one row per step with its number, the action, expected /
// actual where present, and the screenshot as a large preview. Before/after pairs sit side by side on wide screens.
// A click on a preview opens the shared image viewer (components/viewer); each preview has a download link for the
// original file.
import { type EvidenceStep, evidenceFileName, type ImageRef } from '@roverqa/shared';
import { useState } from 'react';
import { DownloadIcon, ExpandIcon } from '../viewer/icons.js';
import { Viewer, type ViewerImage, type ViewerSlide } from '../viewer/Viewer.js';
import './evidence.css';

/** Why a step is in the path and whether it is proven (repro cause analysis); null = plain recorded step. */
export interface StepMark {
  role: string;
  relevance: 'verified' | 'likely' | null;
  reason: string | null;
  /** Full path view: a step that turned out not to matter (drawn faded). */
  dim: boolean;
}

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

export function EvidenceSteps({
  findingId,
  steps,
  url,
  marks,
}: {
  findingId: string;
  steps: readonly EvidenceStep[];
  /** URL of an image by its sha256. */
  url: (sha256: string) => string;
  /** Per step (by position), its role and relevance mark. */
  marks?: readonly (StepMark | null)[];
}) {
  const [open, setOpen] = useState<number | null>(null);
  const { slides, shots } = evidenceSlides(findingId, steps, url);
  const indexOf = (s: EvidenceStep, before: boolean) => shots.findIndex((x) => x.step === s && x.before === before);

  return (
    <>
      <ol className="evidence-steps" data-testid="evidence-steps">
        {steps.map((s) => {
          const pair = !!(s.before && s.image);
          const m = marks?.[s.n - 1] ?? null;
          return (
            <li
              key={s.n}
              className={`evidence-step ${s.symptom ? 'symptom' : ''} ${m?.dim ? 'dim' : ''} ${m?.relevance ?? ''}`}
              data-testid="evidence-step"
              data-role={m?.role || undefined}
            >
              <div className="evidence-num" aria-hidden="true">
                {s.n}
              </div>
              <div className="evidence-body">
                <div className="evidence-action">
                  <span className="sr-only">Step {s.n}: </span>
                  {s.action}
                  {m && (m.role || m.relevance) && (
                    <span className="step-marks">
                      {m.role && <span className={`step-role ${m.role}`}>{m.role}</span>}
                      {m.relevance && (
                        <span className={`step-relevance ${m.relevance}`} data-testid="step-relevance">
                          {m.relevance === 'verified' ? '✓ verified' : 'likely'}
                        </span>
                      )}
                    </span>
                  )}
                </div>
                {m?.reason && <div className="step-reason meta">{m.reason}</div>}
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
