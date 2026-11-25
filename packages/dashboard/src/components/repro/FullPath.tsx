// The full path of a finding (everything Rover did up to the trigger), collapsed by default everywhere: the direct
// path is what people read first. The content mounts only once opened, so its screenshots load on demand.
import { useState } from 'react';

export function FullPath({ steps, note, children }: { steps: number; note?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="full-path" data-testid="full-path" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary data-testid="full-path-summary">
        Full path ({steps} step{steps === 1 ? '' : 's'})
      </summary>
      {open && (
        <>
          {note && <p className="meta repro-note">{note}</p>}
          {children}
        </>
      )}
    </details>
  );
}
