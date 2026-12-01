// The measured value against its limit: for a contrast rule a gauge from 1:1 to 21:1 with the limit marked and the
// two colours as swatches (with a text sample in them); for any other rule a bar of the value against the limit; for
// a lead with no limit, the value alone.
import type { Lead } from '@roverqa/shared';
import { contrastView, gaugePos, limitView } from '../../data/leads-view.js';

const MARKS = [3, 4.5, 7];

export function Measured({ lead }: { lead: Lead }) {
  const c = contrastView(lead);
  if (c) return <ContrastGauge {...c} />;
  const l = limitView(lead);
  if (!l) return null;
  const pct = (n: number, max: number) => `${Math.min(100, (n / max) * 100).toFixed(1)}%`;
  return (
    <div className="measured" data-testid="measured">
      <p className="measured-line">
        <span className="muted">Measured {l.metric}:</span>{' '}
        <strong>
          {l.value}
          {l.unit ? ` ${l.unit}` : ''}
        </strong>
        {l.limit && (
          <>
            {' '}
            <span className="muted">· limit {l.limit}</span>
          </>
        )}
      </p>
      {l.bar && (
        <div className="limit-bar" role="img" aria-label={`${l.value} against a limit of ${l.limit}`}>
          <span className="limit-fill" style={{ width: pct(l.bar.value, l.bar.max) }} />
          <span className="limit-mark" style={{ left: pct(l.bar.limit, l.bar.max) }} />
        </div>
      )}
    </div>
  );
}

function ContrastGauge({
  ratio,
  limit,
  passes,
  foreground,
  background,
}: {
  ratio: number;
  limit: number | null;
  passes: boolean | null;
  foreground: string | null;
  background: string | null;
}) {
  const at = (r: number) => `${(gaugePos(r) * 100).toFixed(1)}%`;
  return (
    <div className="measured contrast" data-testid="contrast-gauge">
      <p className="measured-line">
        <span className="muted">Contrast:</span> <strong>{ratio.toFixed(2)}:1</strong>
        {limit !== null && (
          <>
            {' '}
            <span className={passes ? 'c-ok' : 'c-danger'}>{passes ? 'meets' : 'below'}</span>{' '}
            <span className="muted">the limit of {limit}:1</span>
          </>
        )}
      </p>
      <div className="gauge" role="img" aria-label={`Contrast ${ratio.toFixed(2)} to 1${limit !== null ? `, limit ${limit} to 1` : ''}`}>
        <span className="gauge-track" />
        {MARKS.map((m) => (
          <span key={m} className="gauge-tick" style={{ left: at(m) }}>
            <span className="gauge-tick-label">{m}</span>
          </span>
        ))}
        {limit !== null && <span className="gauge-limit" style={{ left: at(limit) }} data-testid="gauge-limit" />}
        <span className={`gauge-needle ${passes === false ? 'below' : ''}`} style={{ left: at(ratio) }} />
      </div>
      {foreground && background && (
        <div className="swatches">
          <Swatch label="Text" color={foreground} />
          <Swatch label="Background" color={background} />
          <span className="swatch-sample" style={{ color: foreground, background }} data-testid="swatch-sample">
            Aa Sample text
          </span>
        </div>
      )}
    </div>
  );
}

function Swatch({ label, color }: { label: string; color: string }) {
  return (
    <span className="swatch" data-testid="swatch">
      <span className="swatch-chip" style={{ background: color }} aria-hidden="true" />
      <span className="swatch-text">
        {label} <code>{color}</code>
      </span>
    </span>
  );
}
