'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Empty, Field, Loading, Notice, formatDate, useApiQuery } from '@/components/ui';
import type { FirmEvidenceOverview } from '@/components/evidence/types';

type CertFilter = 'ALL' | 'DRAFT' | 'UNSIGNED' | 'FINAL';

const evidenceHref = (matterId: string) => `/workspace/matters/${matterId}?tab=evidence`;

export default function EvidenceOverviewPage() {
  const { data, error, loading } = useApiQuery<FirmEvidenceOverview>('evidence/overview');
  const [filter, setFilter] = useState<CertFilter>('ALL');

  const certs = data?.certificates ?? [];
  const bundles = data?.bundles ?? [];
  const drafts = certs.filter((c) => c.status === 'DRAFT');
  const unsigned = certs.filter((c) => c.status === 'FINAL' && !c.signedCopyStored);
  const shown = certs.filter((c) =>
    filter === 'ALL'
      ? true
      : filter === 'DRAFT'
        ? c.status === 'DRAFT'
        : filter === 'UNSIGNED'
          ? c.status === 'FINAL' && !c.signedCopyStored
          : c.status === 'FINAL',
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Evidence &amp; bundles</h1>
          <p>
            Section 84 certificates and court bundles across the firm. To start a new one, open the matter and go to its
            Evidence &amp; bundles tab.
          </p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="stats" data-testid="evidence-stats">
            <div className="stat">
              <div className="value">{drafts.length}</div>
              <div className="label">Draft certificates</div>
            </div>
            <div className="stat">
              <div className="value">{unsigned.length}</div>
              <div className="label">Final, signed copy not stored</div>
            </div>
            <div className="stat">
              <div className="value">{bundles.filter((b) => b.status === 'DRAFT').length}</div>
              <div className="label">Bundles in progress</div>
            </div>
            <div className="stat">
              <div className="value">{bundles.filter((b) => b.status === 'FINAL').length}</div>
              <div className="label">Bundles finished</div>
            </div>
          </div>

          <section className="card" aria-labelledby="ev-certs-h">
            <h2 id="ev-certs-h">s.84 certificates</h2>
            <Field label="Show">
              <select value={filter} onChange={(e) => setFilter(e.target.value as CertFilter)}>
                <option value="ALL">All certificates</option>
                <option value="DRAFT">Drafts</option>
                <option value="UNSIGNED">Final, waiting for the signed copy</option>
                <option value="FINAL">Final</option>
              </select>
            </Field>
            {shown.length === 0 ? (
              <Empty>{certs.length === 0 ? 'No certificates yet.' : 'None match this filter.'}</Empty>
            ) : null}
            <ul className="list" data-testid="evidence-certificates">
              {shown.map((c) => (
                <li key={c.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={evidenceHref(c.matterId)}>{c.matterReference}</Link>: {c.matterTitle}
                    </div>
                    <div className="meta">
                      {c.signatoryName ? `Signed by ${c.signatoryName} · ` : ''}
                      {c.documentCount} {c.documentCount === 1 ? 'document' : 'documents'}
                      {c.dated ? ` · dated ${formatDate(`${c.dated}T12:00:00+01:00`)}` : ` · started ${formatDate(c.createdAt)}`}
                    </div>
                  </div>
                  {c.status === 'DRAFT' ? (
                    <span className="badge badge-warn">Draft</span>
                  ) : c.status === 'WITHDRAWN' ? (
                    <span className="badge">Withdrawn</span>
                  ) : c.signedCopyStored ? (
                    <span className="badge badge-ok">Signed copy stored</span>
                  ) : (
                    <span className="badge badge-danger">Needs signed copy</span>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="ev-bundles-h">
            <h2 id="ev-bundles-h">Court bundles</h2>
            {bundles.length === 0 ? <Empty>No bundles yet.</Empty> : null}
            <ul className="list" data-testid="evidence-bundles">
              {bundles.map((b) => (
                <li key={b.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={evidenceHref(b.matterId)}>{b.title}</Link>
                    </div>
                    <div className="meta">
                      {b.matterReference}
                      {b.suitNumber ? ` · ${b.suitNumber}` : ''}
                      {b.courtName ? ` · ${b.courtName}` : ''}
                    </div>
                    <div className="meta">
                      {b.items} {b.items === 1 ? 'exhibit' : 'exhibits'}
                      {b.totalPages ? ` · ${b.totalPages} pages` : ''}
                      {b.finalizedAt ? ` · finished ${formatDate(b.finalizedAt)}` : ''}
                    </div>
                  </div>
                  <span className={`badge ${b.status === 'FINAL' ? 'badge-ok' : 'badge-warn'}`}>
                    {b.status === 'FINAL' ? 'Finished' : 'Draft'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
