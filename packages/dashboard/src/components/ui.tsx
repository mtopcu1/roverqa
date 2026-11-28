// Small shared components: Badge, Card, PageHead, Kpi, BlobImg, states.

import type { ImageRef } from '@roverqa/shared';
import { errorMessage } from '@roverqa/shared';
import type { CSSProperties, ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiRequestError } from '../data/api.js';
import type { Tone } from '../data/derive.js';
import { useApi } from '../data/hooks.js';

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

export function PageHead({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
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
  return <div className="empty">{what}…</div>;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="notice danger">{errorMessage(error)}</div>;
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
