// The verification of a finding on the finding detail (data/verification-report.ts): one banner per check of a lead
// the finding was made of, with the verdict and what it means (or where the check is and why it waits), then per
// check the strategies in the order they came and the attempts. A finding with no check shows nothing.
import type { Finding, FindingVerification } from '@roverqa/shared';
import { type CheckRow, checkRows } from '../../data/verification-report.js';
import { Badge } from '../ui.js';

/** Verdict and meaning of every check: what the page leads with, on a phone too. */
export function VerdictBanners({ verification: v, issue }: { verification: FindingVerification; issue: Finding['issue'] }) {
  const rows = checkRows(v);
  if (!rows.length) return null;
  return (
    <>
      {v.read_only && (
        <div className="notice verdict-from-before" data-testid="verification-from-before">
          <strong>From before.</strong> These checks were stored before leads were kept as sent. They are kept read only: nothing is asked
          of a checker for them again.
        </div>
      )}
      {rows.map((c, i) => (
        <section
          key={c.key}
          className={`verdict-banner ${c.tone}`}
          data-testid="verdict-banner"
          data-verdict={c.verdict ?? undefined}
          data-state={c.state}
          aria-label="Check of a lead"
        >
          <div className="verdict-head">
            <Badge tone={c.tone}>{c.label}</Badge>
            <span className="meta wrap-anywhere">Check of lead {c.leadId}</span>
            {issue && i === 0 && (
              <a className="issue-link verdict-issue" href={issue.url} target="_blank" rel="noreferrer" data-testid="verdict-issue-link">
                Issue #{issue.number} ↗
              </a>
            )}
          </div>
          <p className="verdict-line" data-testid="verdict-meaning">
            {c.line}
          </p>
          {c.waiting && (
            <p className="verdict-line meta" data-testid="check-waiting">
              {c.waiting}
            </p>
          )}
        </section>
      ))}
    </>
  );
}

function Strategies({ check: c }: { check: CheckRow }) {
  if (!c.strategies.length) return null;
  return (
    <ol className="verify-strategies" data-testid="verify-strategies" aria-label="Strategies, in the order they came">
      {c.strategies.map((name, i) => (
        // A strategy can come twice: its place in the order is what names it.
        // biome-ignore lint/suspicious/noArrayIndexKey: the list is the order the plans came in and never reorders
        <li key={i} data-testid="verify-strategy">
          <span className="verify-strategy-n" aria-hidden>
            {i + 1}
          </span>
          <span className="verify-strategy-name wrap-anywhere">{name}</span>
        </li>
      ))}
    </ol>
  );
}

function Attempts({ check: c }: { check: CheckRow }) {
  if (!c.attempts.length) return null;
  return (
    <table className="table verify-attempts" data-testid="verify-attempts">
      <thead>
        <tr>
          <th scope="col">Strategy</th>
          <th scope="col">Judgement</th>
          <th scope="col">Confidence</th>
        </tr>
      </thead>
      <tbody>
        {c.attempts.map((a) => (
          <tr key={a.key} data-testid="verify-attempt">
            <th scope="row" data-label="Strategy">
              {a.strategy}
            </th>
            <td data-label="Judgement">
              <Badge tone={a.tone}>{a.judgement}</Badge>
              {a.reason && <div className="meta wrap-anywhere">{a.reason}</div>}
            </td>
            <td data-label="Confidence">{a.confidence ?? 'none'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Under the steps: per check, the strategies of its plans and the attempts its verdict rests on. */
export function VerificationDetails({ verification: v }: { verification: FindingVerification }) {
  const rows = checkRows(v).filter((c) => c.strategies.length || c.attempts.length);
  if (!rows.length) return null;
  return (
    <div className="verify-report" data-testid="verification-report">
      {rows.map((c) => (
        <section className="verify-block" key={c.key} data-testid="verify-check" aria-label={`Check of lead ${c.leadId}`}>
          <h3 className="verify-title wrap-anywhere">
            Check of lead {c.leadId} · {c.label}
          </h3>
          <Strategies check={c} />
          <Attempts check={c} />
        </section>
      ))}
    </div>
  );
}
