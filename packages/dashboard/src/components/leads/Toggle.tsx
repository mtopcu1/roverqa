// Toggle (design component): an on/off switch with its label and, when it can't be used, why not.
import { useId } from 'react';

export function Toggle({
  label,
  checked,
  onChange,
  disabled = false,
  hint,
  testId,
}: {
  label: string;
  checked: boolean;
  onChange?: (next: boolean) => void;
  disabled?: boolean;
  /** Shown under the label: why the switch is off-limits, or what it does. */
  hint?: string | null;
  testId?: string;
}) {
  const hintId = useId();
  return (
    <div className={`toggle-row${disabled ? ' disabled' : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-describedby={hint ? hintId : undefined}
        className={`toggle${checked ? ' on' : ''}`}
        disabled={disabled}
        onClick={() => onChange?.(!checked)}
        data-testid={testId}
      >
        <span className="toggle-knob" aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </button>
      <span className="toggle-text">
        <span aria-hidden="true">{label}</span>
        {hint && (
          <span className="muted toggle-hint" id={hintId}>
            {hint}
          </span>
        )}
      </span>
    </div>
  );
}
