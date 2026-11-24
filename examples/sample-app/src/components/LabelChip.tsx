import type { Label } from '../shared/types.ts';

export function LabelChip({ label }: { label: Label }) {
  return (
    <span className="chip" style={{ borderColor: label.color, color: label.color }}>
      <span className="chip-dot" style={{ background: label.color }} />
      {label.name}
    </span>
  );
}
