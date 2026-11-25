// Every observation of one screen in the shared viewer, one image per slide (opened from the screen panel's thumbnail).
import type { ApiResponse, Screen } from '@roverqa/shared';
import { useState } from 'react';
import { relTime } from '../../data/format.js';
import { useApi, useNow } from '../../data/hooks.js';
import { Viewer, type ViewerSlide } from '../viewer/Viewer.js';

type ObservationView = ApiResponse<'getScreen'>['observations'][number];

const SOURCE: Record<ObservationView['observation']['source'], string> = {
  after_act: 'after an action',
  look: 'look',
  plan_screenshot: 'during navigation',
  route_check: 'route check',
  repro: 'repro run',
};

export function ScreenShots({
  screen,
  observations,
  start = 0,
  onClose,
}: {
  screen: Screen;
  observations: readonly ObservationView[];
  start?: number;
  onClose: () => void;
}) {
  const api = useApi();
  const now = useNow(30_000);
  const [index, setIndex] = useState(start);
  // Newest first, like the rest of the map.
  const list = [...observations].sort((a, b) => b.observation.captured_at.localeCompare(a.observation.captured_at));
  if (!list.length) return null;
  const slides: ViewerSlide[] = list.map(({ observation: o }, i) => ({
    key: o.id,
    counter: `Observation ${i + 1} of ${list.length}`,
    image: {
      src: api.blobUrl(o.image.sha256),
      alt: `${screen.name}, observation ${i + 1}`,
      width: o.image.width,
      height: o.image.height,
      download: { href: api.blobUrl(o.image.sha256), name: `${o.id}.png` },
    },
    caption: (
      <>
        <strong>{screen.name}</strong>
        {o.description.title ? ` · “${o.description.title}”` : ''}
        {o.identity_key.overlay ? ` · + ${o.identity_key.overlay}` : ''}
      </>
    ),
    meta: `${SOURCE[o.source]} · ${relTime(o.captured_at, now)}`,
  }));
  return (
    <Viewer
      label={`Observations of ${screen.name}`}
      slides={slides}
      index={Math.min(index, slides.length - 1)}
      onIndex={setIndex}
      onClose={onClose}
    />
  );
}
