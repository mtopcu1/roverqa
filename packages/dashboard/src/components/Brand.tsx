// The Rover mark and the "rover QA" wordmark. Colours come from CSS (.rover-mark), so the mark follows the theme accent.

/** The rover: antenna, body, camera eye, two wheels. The eye and wheel outlines use the colour behind the mark. */
export function RoverMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="rover-mark" viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" focusable="false">
      <path className="rm-stroke" d="M24 20V11" strokeWidth="3.5" strokeLinecap="round" />
      <circle className="rm-fill" cx="24" cy="8" r="4" />
      <rect className="rm-fill" x="8" y="19" width="48" height="25" rx="9" />
      <circle className="rm-cut" cx="41" cy="31.5" r="6" />
      <circle className="rm-fill" cx="43" cy="30" r="2.2" />
      <circle className="rm-fill rm-wheel" cx="19" cy="50" r="8" strokeWidth="3" />
      <circle className="rm-fill rm-wheel" cx="45" cy="50" r="8" strokeWidth="3" />
    </svg>
  );
}

/** Mark + wordmark. The mark is 1.25 × the text size. */
export function BrandLockup({ size = 16 }: { size?: number }) {
  return (
    <span className="brand-lockup" role="img" aria-label="Rover QA" style={{ fontSize: size }}>
      <RoverMark size={Math.round(size * 1.25)} />
      <span className="wordmark" aria-hidden="true">
        <span className="wm-rover">rover</span>
        <span className="wm-qa">QA</span>
      </span>
    </span>
  );
}
