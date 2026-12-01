// Toggle: an on/off switch (role="switch") for settings that take effect as a whole, like a rule being checked.
// Space and Enter flip it as a button does; while `busy` it keeps focus but ignores clicks (aria-disabled).
export function Toggle({
  on,
  onChange,
  label,
  busy = false,
  testId,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  /** Accessible name: what the switch turns on, e.g. the rule's name. */
  label: string;
  busy?: boolean;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      className={`toggle${on ? ' on' : ''}`}
      aria-checked={on}
      aria-label={label}
      aria-disabled={busy || undefined}
      data-testid={testId}
      onClick={() => {
        if (!busy) onChange(!on);
      }}
    >
      <span className="toggle-knob" aria-hidden="true" />
    </button>
  );
}
