// The engine's verification report on the finding detail (data/verification-report.ts): the verdict banner with the
// cause first, then the strategies in order, the deciding round's attempts, how a broken step was got past and the
// trigger's before and after frames. The direct path and the full path stay in the page's "Steps to reproduce".
import type { Finding, FindingVerification, VerifyReport } from '@roverqa/shared';
import {
  attemptRows,
  brokenStepLadder,
  causeOf,
  pendingLine,
  roundLine,
  STRATEGY_STATE_TEXT,
  strategyRows,
  triggerFrames,
  VERDICTS,
  verdictText,
} from '../../data/verification-report.js';
import { Badge, BlobImg } from '../ui.js';

/** The stored line under a collapsed Details, when it says more than the plain one. */
function Raw({ raw, testId = 'raw-reason' }: { raw: string | null; testId?: string }) {
  if (!raw) return null;
  return (
    <details className="raw-reason" data-testid={testId}>
      <summary>Details</summary>
      <code>{raw}</code>
    </details>
  );
}

/** Verdict and cause: what the page leads with, on a phone too. */
export function VerdictBanner({
  report: r,
  strategies,
  issue,
}: {
  report: VerifyReport;
  strategies: FindingVerification['strategies'];
  issue: Finding['issue'];
}) {
  const v = verdictText(r.verdict);
  const cause = causeOf(r, strategies);
  const round = roundLine(r);
  return (
    <section className={`verdict-banner ${v.tone}`} data-testid="verdict-banner" data-verdict={r.verdict} aria-label="Verification verdict">
      <div className="verdict-head">
        <Badge tone={v.tone}>{v.label}</Badge>
        {round && <span className="meta verdict-round">{round}</span>}
        {issue && (
          <a className="issue-link verdict-issue" href={issue.url} target="_blank" rel="noreferrer" data-testid="verdict-issue-link">
            Issue #{issue.number} ↗
          </a>
        )}
      </div>
      <div className="verdict-cause" data-testid="verdict-cause">
        <span className="k">Cause</span>
        <p>{cause.summary}</p>
        {cause.hypothesis && (
          <p className="meta" data-testid="verdict-hypothesis">
            Assumed: {cause.hypothesis}
          </p>
        )}
        {cause.trigger && <p className="meta">Trigger: {cause.trigger}</p>}
        <Raw raw={cause.raw} />
      </div>
      <details className="verdict-legend" data-testid="verdict-legend">
        <summary>What the verdicts mean</summary>
        <dl>
          {VERDICTS.map((x) => (
            <div
              key={x.verdict}
              className={x.verdict === r.verdict ? 'current' : ''}
              aria-current={x.verdict === r.verdict ? 'true' : undefined}
            >
              <dt>
                <Badge tone={x.tone}>{x.label}</Badge>
              </dt>
              <dd>{x.meaning}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

/** Before the report: planning, running, failed or stopped. Nothing for a finding the engine never verified. */
export function VerificationPending({ verification: v }: { verification: FindingVerification }) {
  const line = pendingLine(v);
  if (!line) return null;
  const tone = v.state === 'failed' ? 'warn' : v.state === 'stopped' || v.state === 'done' ? '' : 'info';
  return (
    <div className={`notice ${tone} verification-pending`} data-testid="verification-pending" data-state={v.state}>
      {line}
      <Raw raw={v.error && v.state !== 'done' ? v.error : null} />
    </div>
  );
}

function Strategies({ verification: v }: { verification: FindingVerification }) {
  const rows = strategyRows(v);
  if (!rows.length) return null;
  return (
    <section className="verify-block" aria-labelledby="verify-strategies">
      <h3 className="verify-title" id="verify-strategies">
        Strategies, in the order the engine tries them
      </h3>
      <ol className="verify-strategies" data-testid="verify-strategies">
        {rows.map((s) => {
          const t = STRATEGY_STATE_TEXT[s.state];
          return (
            <li key={s.index} data-state={s.state} data-testid="verify-strategy">
              <span className="verify-strategy-n" aria-hidden>
                {s.index + 1}
              </span>
              <div className="verify-strategy-body">
                <div className="verify-strategy-head">
                  <span className="verify-strategy-name">{s.name}</span>
                  <Badge tone={t.tone}>{t.label}</Badge>
                </div>
                <div className="meta">
                  {s.steps} step{s.steps === 1 ? '' : 's'} to the trigger's screen
                  {s.result ? ` · ${s.result}` : ''}
                </div>
                {s.note && <div className="meta">{s.note}</div>}
                <Raw raw={s.raw} />
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Attempts({ report }: { report: VerifyReport }) {
  const rows = attemptRows(report);
  if (!rows.length) return null;
  return (
    <section className="verify-block" aria-labelledby="verify-attempts">
      <h3 className="verify-title" id="verify-attempts">
        Attempts of the deciding round
      </h3>
      <table className="table verify-attempts" data-testid="verify-attempts">
        <thead>
          <tr>
            <th scope="col">Fresh app copy</th>
            <th scope="col">Steps reached</th>
            <th scope="col">Result</th>
            <th scope="col">Host load</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.key} data-testid="verify-attempt">
              <th scope="row" data-label="Fresh app copy">
                {a.copy}
                {a.fresh && <span className="meta"> · {a.fresh}</span>}
              </th>
              <td data-label="Steps reached">{a.reached}</td>
              <td data-label="Result">
                <Badge tone={a.tone}>{a.result}</Badge>
                {a.reason && <div className="meta">{a.reason}</div>}
                <Raw raw={a.raw} />
              </td>
              <td data-label="Host load" className={a.busy ? 'c-warn' : ''}>
                {a.load ?? '—'}
                {a.busy ? ' · too busy' : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="meta verify-foot">Host load: 1-minute load average per CPU while measuring.</p>
    </section>
  );
}

function Ladder({ report }: { report: VerifyReport }) {
  const l = brokenStepLadder(report);
  if (!l) return null;
  return (
    <section className="verify-block" aria-labelledby="verify-ladder" data-testid="broken-step-ladder" data-recovered={l.recovered}>
      <h3 className="verify-title" id="verify-ladder">
        Broken step
      </h3>
      <p className="verify-broke">{l.broke}</p>
      <Raw raw={l.raw} />
      <ol className="verify-ladder">
        {l.rungs.map((r, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a strategy can run more than once; the order is the identity.
          <li key={i}>
            <span>{r.name}</span>
            <Badge tone={r.tone}>{r.outcome}</Badge>
          </li>
        ))}
      </ol>
      <p className={`meta ${l.recovered ? 'c-accent' : 'c-warn'}`}>{l.outcome}</p>
    </section>
  );
}

function TriggerFrames({ report }: { report: VerifyReport }) {
  const f = triggerFrames(report);
  if (!f) return null;
  return (
    <section className="verify-block" aria-labelledby="verify-frames">
      <h3 className="verify-title" id="verify-frames">
        Trigger: before and after
      </h3>
      <div className="verify-frames" data-testid="trigger-frames">
        <figure>
          <BlobImg image={f.before} alt="The app right before the trigger" className="verify-frame" />
          <figcaption className="meta">Before</figcaption>
        </figure>
        <figure>
          <BlobImg image={f.after} alt="The app right after the trigger" className="verify-frame" />
          <figcaption className="meta">After</figcaption>
        </figure>
      </div>
    </section>
  );
}

/** Everything of the report under the banner: strategies, attempts, the broken step, the trigger's frames. */
export function VerificationDetails({ verification: v }: { verification: FindingVerification }) {
  const r = v.report;
  return (
    <div className="verify-report" data-testid="verification-report">
      <Strategies verification={v} />
      {r && <Attempts report={r} />}
      {r && <Ladder report={r} />}
      {r && <TriggerFrames report={r} />}
    </div>
  );
}
