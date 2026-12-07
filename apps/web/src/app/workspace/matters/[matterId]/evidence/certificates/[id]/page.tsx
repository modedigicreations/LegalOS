'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { CERTIFICATE_STATUS_LABELS } from '@legalos/contracts';
import { Loading, Notice, useApiQuery } from '@/components/ui';
import type { CertificateView } from '@/components/evidence/types';

export default function CertificatePage() {
  const { matterId, id } = useParams<{ matterId: string; id: string }>();
  const { data, error, loading } = useApiQuery<CertificateView>(`matters/${matterId}/evidence/certificates/${id}`);
  return (
    <>
      <p className="crumbs no-print">
        <Link href={`/workspace/matters/${matterId}?tab=evidence`}>← Evidence & bundles</Link>
      </p>
      <div className="page-head no-print">
        <div>
          <h1 id="main-heading">s.84 certificate</h1>
          {data ? (
            <p>
              {CERTIFICATE_STATUS_LABELS[data.status]}
              {data.sha256 ? ` · fingerprint ${data.sha256.slice(0, 16)}…` : ''}
            </p>
          ) : null}
        </div>
        <button type="button" className="btn btn-secondary btn-small" onClick={() => window.print()}>
          Print or save as PDF
        </button>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          {data.status === 'DRAFT' ? (
            <Notice tone="warn">Draft. The date is filled in when you finalise it; finalise before it is signed.</Notice>
          ) : null}
          {data.status === 'WITHDRAWN' ? <Notice tone="error">Withdrawn: {data.withdrawnReason}</Notice> : null}
          <article className="fee-note certificate" data-testid="certificate-text">
            {data.text}
          </article>
        </>
      ) : null}
    </>
  );
}
