// Result of "Create GitHub issue": the new issue with a link to it, or the error, what to do about it and Retry.
import type { Finding } from '@roverqa/shared';
import { useEffect, useId, useRef } from 'react';
import { Link } from 'react-router';
import { fileIssueHelp } from '../../data/file-issue.js';
import { useModal } from '../useModal.js';

export type FileIssueResult = { ok: true; issue: NonNullable<Finding['issue']> } | { ok: false; error: unknown };

export function FileIssueDialog({
  result,
  hasGithub,
  retrying,
  onRetry,
  onClose,
  returnFocus,
}: {
  result: FileIssueResult;
  hasGithub: boolean;
  retrying: boolean;
  onRetry: () => void;
  onClose: () => void;
  /** Where focus goes on close when the button that opened the dialog is gone (Open issue replaced it). */
  returnFocus?: () => HTMLElement | null | undefined;
}) {
  const first = useRef<HTMLAnchorElement & HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useModal(box, onClose, { initialFocus: first, returnFocus });
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus the main button again when a retry turns failure into success
  useEffect(() => first.current?.focus(), [result.ok]);
  const help = result.ok ? null : fileIssueHelp(result.error, hasGithub);
  const id = useId();

  return (
    <div className="modal-backdrop">
      <div
        ref={box}
        className="modal file-issue-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-issue-title"
        aria-describedby={result.ok ? `${id}-created` : `${id}-error ${id}-hint`}
        data-testid="file-issue-dialog"
        data-outcome={result.ok ? 'created' : 'failed'}
      >
        <header className="modal-head">
          <h2 id="file-issue-title">{result.ok ? 'Issue created' : 'Could not create the issue'}</h2>
        </header>
        {result.ok ? (
          <p id={`${id}-created`} data-testid="file-issue-created">
            Issue #{result.issue.number} created in {result.issue.repo}
          </p>
        ) : (
          <>
            <div className="notice danger" id={`${id}-error`} data-testid="file-issue-error">
              {help!.message}
            </div>
            <p className="meta" id={`${id}-hint`} data-testid="file-issue-hint">
              {help!.hint}
              {help!.settings && (
                <>
                  {' '}
                  <Link to="/settings/github" onClick={onClose}>
                    Open Settings
                  </Link>
                </>
              )}
            </p>
          </>
        )}
        <footer className="modal-foot">
          {result.ok ? (
            <a ref={first} className="btn primary" href={result.issue.url} target="_blank" rel="noreferrer">
              Open issue
            </a>
          ) : (
            <button ref={first} type="button" className="btn primary" disabled={retrying} aria-busy={retrying} onClick={onRetry}>
              {retrying ? (
                <>
                  <span className="spinner" aria-hidden /> Creating issue…
                </>
              ) : (
                'Retry'
              )}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
