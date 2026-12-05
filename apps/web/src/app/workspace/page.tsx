'use client';

import Link from 'next/link';
import { useSession } from '@/lib/client/session';
import type { ContractsResponse, ObligationItem, Row } from '@/lib/client/types';
import { DueLabel, Empty, Loading, Notice, StatusBadge, formatDate, useApiQuery } from '@/components/ui';

export default function Dashboard() {
  const { profile } = useSession();
  const matters = useApiQuery<{ matters: Row[] }>('matters');
  const upcoming = useApiQuery<{ obligations: ObligationItem[] }>('obligations', { dueWithinDays: 30 });
  const contracts = useApiQuery<ContractsResponse>('contracts');

  const open = (upcoming.data?.obligations ?? []).filter((o) => o.status === 'ACTIVE' || o.status === 'OVERDUE');
  const overdue = open.filter((o) => o.status === 'OVERDUE' || o.daysRemaining < 0);
  const pendingAi = (matters.data?.matters ?? []).reduce((n, m) => n + Number(m.pending_ai_reviews ?? 0), 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Good day{profile?.user.fullName ? `, ${profile.user.fullName.split(' ')[0]}` : ''}</h1>
          <p>{profile?.tenant?.name}</p>
        </div>
        <Link href="/workspace/matters?new=1" className="btn">
          New matter
        </Link>
      </div>

      <div className="stats">
        <div className="stat">
          <span className="value">{matters.data ? matters.data.matters.length : '…'}</span>
          <span className="label">Matters</span>
        </div>
        <div className="stat">
          <span className="value">{upcoming.data ? open.length : '…'}</span>
          <span className="label">Deadlines in 30 days</span>
        </div>
        <div className="stat">
          <span className="value" style={overdue.length ? { color: 'var(--danger-text)' } : undefined}>
            {upcoming.data ? overdue.length : '…'}
          </span>
          <span className="label">Overdue</span>
        </div>
        <div className="stat">
          <span className="value">{matters.data ? pendingAi : '…'}</span>
          <span className="label">AI reviews waiting</span>
        </div>
      </div>

      <div className="grid grid-2">
        <section className="card" aria-labelledby="next-deadlines">
          <div className="card-head">
            <h2 id="next-deadlines">Next deadlines</h2>
            <Link href="/workspace/deadlines">All deadlines</Link>
          </div>
          {upcoming.error ? <Notice tone="error">{upcoming.error}</Notice> : null}
          {upcoming.loading && !upcoming.data ? <Loading /> : null}
          {upcoming.data && open.length === 0 ? <Empty>Nothing due in the next 30 days.</Empty> : null}
          <ul className="list">
            {open.slice(0, 8).map((o) => (
              <li key={o.id}>
                <Link className="main row-link" href={`/workspace/matters/${o.matterId}?tab=deadlines`}>
                  <div className="title">{o.title}</div>
                  <div className="meta">
                    {o.matterReference} · {formatDate(o.dueDate)}
                    {o.responsibleName ? ` · ${o.responsibleName}` : ''}
                  </div>
                </Link>
                <div className="side">
                  <DueLabel days={o.daysRemaining} status={o.status} />
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section className="card" aria-labelledby="recent-matters">
          <div className="card-head">
            <h2 id="recent-matters">Recent matters</h2>
            <Link href="/workspace/matters">All matters</Link>
          </div>
          {matters.error ? <Notice tone="error">{matters.error}</Notice> : null}
          {matters.loading && !matters.data ? <Loading /> : null}
          {matters.data && matters.data.matters.length === 0 ? (
            <Empty>
              No matters yet. <Link href="/workspace/matters?new=1">Open your first matter</Link>.
            </Empty>
          ) : null}
          <ul className="list">
            {(matters.data?.matters ?? []).slice(0, 6).map((m) => (
              <li key={m.id}>
                <Link className="main row-link" href={`/workspace/matters/${m.id}`}>
                  <div className="title">{m.title}</div>
                  <div className="meta">
                    {m.reference_code} · {m.module}
                    {Number(m.total_milestones) ? ` · ${m.verified_milestones}/${m.total_milestones} milestones` : ''}
                  </div>
                </Link>
                <div className="side">
                  <StatusBadge status={m.status} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>

      {contracts.data && contracts.data.summary.total > 0 ? (
        <section className="card" aria-labelledby="contracts-summary">
          <div className="card-head">
            <h2 id="contracts-summary">Contracts</h2>
            <Link href="/workspace/contracts">Contract register</Link>
          </div>
          <div className="stats" style={{ marginBlockEnd: 0 }}>
            <div className="stat">
              <span className="value">{contracts.data.summary.active}</span>
              <span className="label">Active</span>
            </div>
            <div className="stat">
              <span className="value">{contracts.data.summary.expiringIn90Days}</span>
              <span className="label">Expiring in 90 days</span>
            </div>
            <div className="stat">
              <span className="value">{contracts.data.summary.autoRenewing}</span>
              <span className="label">Auto-renewing</span>
            </div>
            <div className="stat">
              <span className="value">{contracts.data.summary.awaitingKeyTermReview}</span>
              <span className="label">Key terms to review</span>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}
