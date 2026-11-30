// "Download all as PDF": the finding's repro as one file (a cover, one page per step of the direct path, the full path
// in an appendix). Against control it is the
// auth'd route GET /api/v1/findings/{id}/repro.pdf (same-origin session, cached there by evidence hash). In fixture
// mode there is no server, so the same builder runs in the browser on the sample data.
import { type AppendixStep, type EvidenceStep, errorMessage, type Finding, reproPdfFileName } from '@roverqa/shared';
import { useState } from 'react';
import type { Api } from '../../data/api.js';
import { DownloadIcon } from '../viewer/icons.js';

/** URL of the repro PDF route, next to the blob route the API already knows. */
function reproPdfRoute(api: Api, findingId: string): string {
  const base = api.blobUrl('x').replace(/\/api\/v1\/blobs\/x$/, '');
  return `${base}/api/v1/findings/${encodeURIComponent(findingId)}/repro.pdf`;
}

/** Fixture mode: build the PDF in the browser from the steps it already shows. */
async function buildFixturePdf(
  api: Api,
  f: Finding,
  steps: readonly EvidenceStep[],
  cover: { area: string | null; screen: string | null; run: string | null },
  appendix: readonly AppendixStep[] | null = null,
): Promise<Blob> {
  const { buildReproPdf } = await import('@roverqa/shared/repro-pdf');
  const shas = new Set(steps.flatMap((s) => [s.image?.sha256, s.before?.sha256]).filter((x): x is string => !!x));
  const bytes = new Map<string, Uint8Array>();
  await Promise.all(
    [...shas].map(async (sha) => {
      const res = await fetch(api.blobUrl(sha));
      if (res.ok) bytes.set(sha, new Uint8Array(await res.arrayBuffer()));
    }),
  );
  const pdf = await buildReproPdf({
    finding: { id: f.id, title: f.title, severity: f.severity, status: f.status },
    cover: { ...cover, environment: null, date: f.reported_at, link: location.href, issue: f.issue?.url ?? null },
    steps,
    appendix,
    readImage: (sha) => bytes.get(sha) ?? null,
  });
  return new Blob([pdf as BlobPart], { type: 'application/pdf' });
}

function save(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

export function ReproPdfButton({
  api,
  finding,
  steps,
  appendix = null,
  cover,
}: {
  api: Api;
  finding: Finding;
  steps: readonly EvidenceStep[];
  appendix?: readonly AppendixStep[] | null;
  cover: { area: string | null; screen: string | null; run: string | null };
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = reproPdfFileName(finding.id);
  if (api.mode === 'api')
    return (
      <a className="btn" href={reproPdfRoute(api, finding.id)} download={name} data-testid="repro-pdf">
        <DownloadIcon size={14} /> Download all as PDF
      </a>
    );
  const onClick = async () => {
    setBusy(true);
    setError(null);
    try {
      const url = URL.createObjectURL(await buildFixturePdf(api, finding, steps, cover, appendix));
      save(url, name);
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn" onClick={onClick} disabled={busy} data-testid="repro-pdf">
        <DownloadIcon size={14} /> {busy ? 'Building PDF…' : 'Download all as PDF'}
      </button>
      {error && (
        <span className="c-danger meta" role="alert">
          PDF failed: {error}
        </span>
      )}
    </>
  );
}
