// Small shared components: Badge, Card, PageHead, Kpi, BlobImg, states.

import type { ImageRef } from '@roverqa/shared';
import { errorMessage } from '@roverqa/shared';
import { type ComponentProps, type CSSProperties, type ReactNode, useEffect } from 'react';
import { Link } from 'react-router';
import { ApiRequestError } from '../data/api.js';
import type { Tone } from '../data/derive.js';
import { useApi } from '../data/hooks.js';

export const errorText = errorMessage;

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Card({
  title,
  right,
  children,
  className = '',
  style,
  testId,
  as: Heading = 'h2',
}: {
  title?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
  testId?: string;
  /** Heading level of the title: h2 under the page's h1, h3 for a card inside a titled section. */
  as?: 'h2' | 'h3';
}) {
  return (
    <section className={`card ${className}`} style={style} data-testid={testId}>
      {(title || right) && (
        <Heading className="card-title">
          {title}
          <span className="spacer" />
          {right}
        </Heading>
      )}
      {children}
    </section>
  );
}

/** A data table. On narrow screens it scrolls sideways inside its own box instead of widening the page. */
export function Table({ className, ...props }: ComponentProps<'table'>) {
  return (
    <div className="table-scroll">
      <table className={className ? `table ${className}` : 'table'} {...props} />
    </div>
  );
}

/** Props of a toggle chip: the `active` look and aria-pressed always go together. */
export const chipToggle = (on: boolean) => ({ className: `chip ${on ? 'active' : ''}`, 'aria-pressed': on });

/** The link that opens a clickable table row's page: the row click is a mouse shortcut, this is the keyboard path. */
export function RowLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="row-link" onClick={(e) => e.stopPropagation()}>
      {children}
    </Link>
  );
}

/** The window title (tab, bookmark, history entry) names the page: "<title> · Rover QA". */
export function usePageTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Rover QA`;
  }, [title]);
}

/** The page heading. It takes focus (tabIndex -1) when a page change leaves focus behind: see Layout. */
export function PageHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  usePageTitle(title);
  return (
    <header className="page-head">
      <div>
        <h1 className="page-title" tabIndex={-1}>
          {title}
        </h1>
        {sub && <div className="page-sub">{sub}</div>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </header>
  );
}

export function Kpi({ label, value, note, tone }: { label: string; value: ReactNode; note: ReactNode; tone?: Tone }) {
  return (
    <div className="card kpi">
      <div className="label">{label}</div>
      <div className={`value ${tone && tone !== 'neutral' ? `c-${tone}` : ''}`}>{value}</div>
      <div className="note">{note}</div>
    </div>
  );
}

/** Image from the blob store (or the fixture blob dir), by `ImageRef.sha256`. */
export function BlobImg({
  image,
  alt,
  className = 'thumb',
  style,
}: {
  image: Pick<ImageRef, 'sha256' | 'width' | 'height'> | null | undefined;
  alt: string;
  className?: string;
  style?: CSSProperties;
}) {
  const api = useApi();
  if (!image) return <div className={className} style={{ ...style, background: 'var(--bg-raised)' }} title={alt} />;
  return (
    <img
      className={className}
      style={style}
      src={api.blobUrl(image.sha256)}
      alt={alt}
      width={image.width}
      height={image.height}
      loading="lazy"
    />
  );
}

export function Loading({ what = 'Loading' }: { what?: string }) {
  return (
    <div className="empty" role="status" aria-busy="true" data-testid="loading">
      {what}…
    </div>
  );
}

/** The parts of a TanStack query (or `useQ`) that `QueryState` reads. */
export interface QueryLike {
  isLoading: boolean;
  error: unknown;
  data?: unknown;
  refetch: () => unknown;
}

/** "Couldn't load <what>: <message>" with a Retry that refetches the failed queries. */
export function LoadError({ what, errors, onRetry }: { what: string; errors: unknown[]; onRetry: () => void }) {
  const messages = [...new Set(errors.map(errorText))];
  return (
    <div className="notice danger row load-error" role="alert" data-testid="load-error">
      <span>
        Couldn't load {what}: {messages.join(' · ')}
      </span>
      <button type="button" className="btn sm" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

/**
 * Loading, then error, then the content: a failed query never renders as an empty state. A query that failed with no
 * data replaces the content with the error; one that failed to refresh keeps its last data and shows the error above.
 * Disabled queries (a parameter isn't known yet) count as neither loading nor failed.
 */
export function QueryState({ q, what, children }: { q: QueryLike | readonly QueryLike[]; what: string; children?: ReactNode }) {
  const qs: readonly QueryLike[] = Array.isArray(q) ? q : [q as QueryLike];
  const failed = qs.filter((x) => x.error);
  const retry = () => {
    for (const x of failed) x.refetch();
  };
  if (failed.some((x) => x.data === undefined)) return <LoadError what={what} errors={failed.map((x) => x.error)} onRetry={retry} />;
  if (qs.some((x) => x.isLoading)) return <Loading what={`Loading ${what}`} />;
  return (
    <>
      {failed.length > 0 && <LoadError what={what} errors={failed.map((x) => x.error)} onRetry={retry} />}
      {children}
    </>
  );
}

export function ErrorNote({ error, className }: { error: unknown; className?: string }) {
  if (!error) return null;
  return (
    <div className={`notice danger${className ? ` ${className}` : ''}`} role="alert">
      {errorText(error)}
    </div>
  );
}

/** True when control answered 404 for the thing asked for. */
export const isNotFound = (error: unknown) => error instanceof ApiRequestError && error.status === 404;

/** A link to something that doesn't exist: say so and offer the way back. */
export function NotFound({ what, to, back }: { what: string; to: string; back: string }) {
  return (
    <div className="empty not-found" role="status" data-testid="not-found">
      <strong>{what} not found.</strong> The link may be wrong, or it belongs to another project. <Link to={to}>{back}</Link>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** "Showing N of M" under a long list, with a button for the next page while there is one. */
export function ListMore({
  shown,
  total,
  hasMore,
  loading,
  onMore,
  what,
}: {
  shown: number;
  total: number | undefined;
  hasMore: boolean;
  loading: boolean;
  onMore: () => void;
  what: string;
}) {
  if (!hasMore && (total === undefined || total <= shown)) return null;
  return (
    <div className="row list-more" data-testid="list-more">
      <span className="muted">
        Showing {shown} of {total ?? `${shown}+`} {what}
      </span>
      {hasMore && (
        <button type="button" className="btn sm" disabled={loading} onClick={onMore}>
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
}

/** Quiet "+N offline" / "Hide offline" switch for agent lists (collapsed by default where it is used). */
export function OfflineToggle({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  if (!count) return null;
  return (
    <button type="button" className="chip quiet" aria-expanded={open} data-testid="offline-toggle" onClick={onToggle}>
      {open ? 'Hide offline' : `+${count} offline`}
    </button>
  );
}
