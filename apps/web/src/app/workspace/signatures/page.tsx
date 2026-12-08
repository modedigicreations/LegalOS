'use client';

import Link from 'next/link';
import { SIGNATURE_STATUS_LABELS } from '@legalos/contracts';
import { Empty, Loading, Notice, formatDate, useApiQuery } from '@/components/ui';
import { SignerList } from '@/components/signatures/SignForm';
import type { SignatureRequestView } from '@/components/signatures/types';

const tabHref = (r: SignatureRequestView) => `/workspace/matters/${r.matterId}?tab=signatures`;

function Rows({ items, testid }: { items: SignatureRequestView[]; testid: string }) {
  return (
    <ul className="list" data-testid={testid}>
      {items.map((r) => {
        const signed = r.signers.filter((s) => s.status === 'SIGNED').length;
        return (
          <li key={r.id} style={{ display: 'block' }}>
            <div className="money-row">
              <div className="main">
                <div className="title">
                  <Link href={tabHref(r)}>{r.title}</Link>
                </div>
                <div className="meta">
                  {r.matterReference} · {r.matterTitle} · {signed} of {r.signers.length} signed · sent {formatDate(r.createdAt)}
                </div>
              </div>
              <span className={`badge ${r.status === 'COMPLETED' ? 'badge-ok' : r.status === 'PENDING' ? 'badge-warn' : 'badge-danger'}`}>
                {SIGNATURE_STATUS_LABELS[r.status]}
              </span>
            </div>
            <SignerList request={r} />
          </li>
        );
      })}
    </ul>
  );
}

export default function SignaturesOverviewPage() {
  const { data, error, loading } = useApiQuery<{ requests: SignatureRequestView[] }>('signatures/overview');
  const all = data?.requests ?? [];
  const mine = all.filter((r) => r.myTurn);
  const open = all.filter((r) => r.status === 'PENDING');
  const recent = all.filter((r) => r.status !== 'PENDING');
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Signatures</h1>
          <p>Documents out for electronic signature across the firm. Send a new one from a matter&apos;s Signatures tab.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="stats" data-testid="signature-stats">
            <div className="stat">
              <div className="value">{mine.length}</div>
              <div className="label">Waiting for you</div>
            </div>
            <div className="stat">
              <div className="value">{open.length}</div>
              <div className="label">Out for signature</div>
            </div>
            <div className="stat">
              <div className="value">{recent.filter((r) => r.status === 'COMPLETED').length}</div>
              <div className="label">Signed in the last 90 days</div>
            </div>
          </div>
          <section className="card" aria-labelledby="sig-mine-h">
            <h2 id="sig-mine-h">Waiting for your signature</h2>
            {mine.length === 0 ? <Empty>Nothing for you to sign.</Empty> : <Rows items={mine} testid="signatures-mine" />}
          </section>
          <section className="card" aria-labelledby="sig-open-h">
            <h2 id="sig-open-h">Out for signature</h2>
            {open.length === 0 ? <Empty>Nothing waiting.</Empty> : <Rows items={open} testid="signatures-open" />}
          </section>
          <section className="card" aria-labelledby="sig-done-h">
            <h2 id="sig-done-h">Finished in the last 90 days</h2>
            {recent.length === 0 ? <Empty>None yet.</Empty> : <Rows items={recent} testid="signatures-done" />}
          </section>
        </>
      ) : null}
    </>
  );
}
