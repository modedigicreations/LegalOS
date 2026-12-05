'use client';

import Link from 'next/link';
import type { Row } from '@/lib/client/types';
import { Empty, Loading, Notice, StatusBadge, humanize, useApiQuery } from '@/components/ui';
import { useSession } from '@/lib/client/session';

export default function PortalHome() {
  const { profile } = useSession();
  const { data, error, loading } = useApiQuery<{ matters: Row[] }>('portal/matters');
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Your matters</h1>
          <p>{profile?.user.email}</p>
        </div>
      </div>
      <section className="card">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {loading && !data ? <Loading /> : null}
        {data && data.matters.length === 0 ? <Empty>No matters have been shared with you yet.</Empty> : null}
        <ul className="list">
          {(data?.matters ?? []).map((m) => (
            <li key={m.id}>
              <Link className="main row-link" href={`/portal/matters/${m.id}`}>
                <div className="title">{m.title}</div>
                <div className="meta">
                  {m.tenant_name} · {m.reference_code}
                </div>
                <div className="meta">You are: {(m.party_roles ?? []).map(humanize).join(', ')}</div>
              </Link>
              <div className="side">
                <StatusBadge status={m.status} />
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
