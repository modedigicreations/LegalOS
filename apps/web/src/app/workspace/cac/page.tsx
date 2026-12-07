'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CAC_ENTITY_TYPE_LABELS } from '@legalos/contracts';
import { Empty, Loading, Notice, formatDate, useApiQuery } from '@/components/ui';
import { day, type CacOverview } from '@/components/cac/types';

export default function CacOverviewPage() {
  const { data, error, loading } = useApiQuery<CacOverview>('cac/overview');
  const [onlyOverdue, setOnlyOverdue] = useState(false);
  const upcoming = (data?.upcoming ?? []).filter((f) => !onlyOverdue || f.overdue);
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Company secretarial</h1>
          <p>Annual returns, AGMs and change filings for every company the firm looks after.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="stats" data-testid="cac-stats">
            <div className="stat">
              <div className="value">{data.entities.filter((e) => e.status === 'ACTIVE').length}</div>
              <div className="label">Active companies and names</div>
            </div>
            <div className="stat">
              <div className="value">{data.overdue}</div>
              <div className="label">Filings overdue</div>
            </div>
            <div className="stat">
              <div className="value">{data.dueIn30}</div>
              <div className="label">Due in the next 30 days</div>
            </div>
          </div>

          <section className="card" aria-labelledby="cac-due-h">
            <h2 id="cac-due-h">Due in the next 90 days</h2>
            <label className="check">
              <input type="checkbox" checked={onlyOverdue} onChange={(e) => setOnlyOverdue(e.target.checked)} />
              <span>Overdue only</span>
            </label>
            {upcoming.length === 0 ? <Empty>Nothing due.</Empty> : null}
            <ul className="list" data-testid="cac-upcoming">
              {upcoming.map((f) => (
                <li key={f.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={`/workspace/matters/${f.matterId}?tab=cac`}>{f.entityName}</Link>: {f.title}
                    </div>
                    <div className="meta">{f.registrationNumber}</div>
                  </div>
                  <span className={`badge ${f.overdue ? 'badge-danger' : 'badge-warn'}`}>
                    {f.overdue ? 'Overdue' : 'Due'} {formatDate(day(f.dueDate))}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="cac-all-h">
            <h2 id="cac-all-h">All companies</h2>
            {data.entities.length === 0 ? (
              <Empty>None yet. Add a company from the Company secretarial tab of a compliance or contracts matter.</Empty>
            ) : null}
            <ul className="list" data-testid="cac-entities">
              {data.entities.map((e) => (
                <li key={e.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={`/workspace/matters/${e.matterId}?tab=cac`}>{e.name}</Link>
                    </div>
                    <div className="meta">
                      {e.registrationNumber} · {CAC_ENTITY_TYPE_LABELS[e.entityType]} · {e.matterReference}
                    </div>
                    {e.nextFiling ? (
                      <div className="meta">
                        Next: {e.nextFiling.title}, {formatDate(day(e.nextFiling.dueDate))}
                      </div>
                    ) : null}
                  </div>
                  {e.status !== 'ACTIVE' ? (
                    <span className="badge">{e.status === 'STRUCK_OFF' ? 'Struck off' : 'Wound up'}</span>
                  ) : e.overdueCount ? (
                    <span className="badge badge-danger">{e.overdueCount} overdue</span>
                  ) : (
                    <span className="badge badge-ok">Up to date</span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
