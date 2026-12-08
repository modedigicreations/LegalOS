'use client';

import Link from 'next/link';
import { SIGNATURE_STATUS_LABELS } from '@legalos/contracts';
import { Empty, Loading, Notice, formatDate, useApiQuery } from '@/components/ui';
import type { SignatureRequestView } from '@/components/signatures/types';

export default function PortalSignaturesPage() {
  const { data, error, loading } = useApiQuery<{ requests: SignatureRequestView[] }>('portal/signatures');
  const all = data?.requests ?? [];
  const toSign = all.filter((r) => r.myTurn);
  const others = all.filter((r) => !r.myTurn);
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Documents to sign</h1>
          <p>Your lawyer sends documents here for you to sign electronically.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <section className="card" aria-labelledby="to-sign-h">
            <h2 id="to-sign-h">Waiting for you</h2>
            {toSign.length === 0 ? <Empty>Nothing to sign right now.</Empty> : null}
            <ul className="list" data-testid="portal-to-sign">
              {toSign.map((r) => (
                <li key={r.id}>
                  <Link className="main row-link" href={`/portal/signatures/${r.id}`}>
                    <div className="title">{r.title}</div>
                    <div className="meta">
                      {r.firmName} · {r.matterReference} · sent {formatDate(r.createdAt)}
                    </div>
                  </Link>
                  <span className="badge badge-warn">Sign now</span>
                </li>
              ))}
            </ul>
          </section>
          <section className="card" aria-labelledby="signed-h">
            <h2 id="signed-h">Other requests</h2>
            {others.length === 0 ? <Empty>None.</Empty> : null}
            <ul className="list" data-testid="portal-signed">
              {others.map((r) => (
                <li key={r.id}>
                  <Link className="main row-link" href={`/portal/signatures/${r.id}`}>
                    <div className="title">{r.title}</div>
                    <div className="meta">
                      {r.firmName} · {r.matterReference}
                      {r.status === 'PENDING' && r.myStatus === 'PENDING' ? ' · waiting for someone before you' : ''}
                    </div>
                  </Link>
                  <span className={`badge ${r.status === 'COMPLETED' ? 'badge-ok' : r.status === 'PENDING' ? '' : 'badge-danger'}`}>
                    {r.status === 'PENDING' && r.myStatus === 'SIGNED' ? 'You signed' : SIGNATURE_STATUS_LABELS[r.status]}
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
