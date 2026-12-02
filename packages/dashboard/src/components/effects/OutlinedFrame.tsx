// A frame with outlined regions (clicked, removed, changed, new), each labelled, and the legend of the kinds shown.
// Used for an act's before and after frames and for a screen's last and this visit.
import type { ImageRef } from '@roverqa/shared';
import { type FrameBox, REGION_LABEL, type RegionKind, regionBox } from '../../data/effects-view.js';
import { BlobImg } from '../ui.js';
import './effects.css';

// Literal class names, so the stylesheet's classes can be traced to this component.
const REGION_CLASS: Record<RegionKind, string> = {
  clicked: 'region-clicked',
  removed: 'region-removed',
  changed: 'region-changed',
  new: 'region-new',
  other: 'region-other',
};

/** A box at the top edge has no room for its label above it, so the label goes just inside the box. */
const labelInside = (b: FrameBox, image: ImageRef) => b.rect.top < image.height * 0.06;

export function OutlinedFrame({
  image,
  alt,
  caption,
  boxes,
  testId,
}: {
  image: ImageRef | null;
  alt: string;
  caption: string;
  boxes: readonly FrameBox[];
  testId?: string;
}) {
  return (
    <figure className="frame" data-testid={testId}>
      <figcaption className="frame-caption meta">{caption}</figcaption>
      <div className="frame-shot">
        {/* The frame keeps the image's own proportions, so the outlines (in % of the image) sit on what they mark. */}
        <BlobImg
          image={image}
          alt={alt}
          className="frame-img"
          style={image ? { aspectRatio: `${image.width} / ${image.height}` } : undefined}
        />
        {image &&
          boxes.map((b) => (
            <span
              key={b.key}
              className={`region ${REGION_CLASS[b.kind]}${b.active ? ' active' : ''}${labelInside(b, image) ? ' label-inside' : ''}`}
              style={regionBox(b.rect, image)}
              data-testid="region"
              data-kind={b.kind}
            >
              <span className="region-label">{b.label ?? REGION_LABEL[b.kind]}</span>
            </span>
          ))}
      </div>
    </figure>
  );
}

export function RegionLegend({ kinds, labels = REGION_LABEL }: { kinds: readonly RegionKind[]; labels?: Record<RegionKind, string> }) {
  if (!kinds.length) return null;
  return (
    <ul className="region-legend" aria-label="Outlines">
      {kinds.map((k) => (
        <li key={k} className={`region-key ${REGION_CLASS[k]}`}>
          {labels[k]}
        </li>
      ))}
    </ul>
  );
}
