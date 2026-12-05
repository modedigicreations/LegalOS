'use client';

import Link from 'next/link';
import { Empty, StatusBadge, formatDate, formatMoney } from '@/components/ui';
import type { TabProps } from './common';

export function OverviewTab({ matterId, dossier }: TabProps) {
  const { matter, propertyTransaction: pt } = dossier;
  const dd = dossier.dueDiligenceChecklist;
  const ddDone = dd.filter((i) => i.status === 'VERIFIED' || i.status === 'WAIVED').length;
  const flagged = dd.filter((i) => i.status === 'ISSUE_FLAGGED').length;
  const ms = dossier.milestones;
  const msDone = ms.filter((m) => m.status === 'VERIFIED').length;
  const openObligations = dossier.obligations.filter((o) => o.status === 'ACTIVE' || o.status === 'OVERDUE');
  const tab = (t: string) => `/workspace/matters/${matterId}?tab=${t}`;

  return (
    <>
      <div className="stats">
        {dd.length ? (
          <Link href={tab('diligence')} className="stat row-link">
            <span className="value">
              {ddDone}/{dd.length}
            </span>
            <span className="label">Checks done{flagged ? ` · ${flagged} flagged` : ''}</span>
          </Link>
        ) : null}
        <Link href={tab('milestones')} className="stat row-link">
          <span className="value">
            {msDone}/{ms.length}
          </span>
          <span className="label">Milestones verified</span>
        </Link>
        <Link href={tab('documents')} className="stat row-link">
          <span className="value">{dossier.documents.length}</span>
          <span className="label">Documents</span>
        </Link>
        <Link href={tab('deadlines')} className="stat row-link">
          <span className="value">{openObligations.length}</span>
          <span className="label">Open deadlines</span>
        </Link>
      </div>

      <div className="grid grid-2">
        <section className="card">
          <h2>Details</h2>
          <dl className="kv">
            <dt>Status</dt>
            <dd>
              <StatusBadge status={matter.status} />
            </dd>
            <dt>Opened</dt>
            <dd>{formatDate(matter.created_at)}</dd>
            <dt>Currency</dt>
            <dd>{matter.currency}</dd>
            {matter.description ? (
              <>
                <dt>Description</dt>
                <dd>{matter.description}</dd>
              </>
            ) : null}
            {pt ? (
              <>
                <dt>Property</dt>
                <dd>{pt.property_address}</dd>
                <dt>Title</dt>
                <dd>
                  {pt.title_type}
                  {pt.title_reference_number ? ` · ${pt.title_reference_number}` : ''}
                </dd>
                {pt.survey_plan_number ? (
                  <>
                    <dt>Survey plan</dt>
                    <dd>{pt.survey_plan_number}</dd>
                  </>
                ) : null}
                <dt>Location</dt>
                <dd>{[pt.local_government_area, pt.state_or_region].filter(Boolean).join(', ') || '—'}</dd>
                <dt>Price</dt>
                <dd>{formatMoney(pt.agreed_purchase_price_minor, matter.currency)}</dd>
              </>
            ) : null}
          </dl>
        </section>
        <section className="card">
          <h2>Coming up</h2>
          {openObligations.length === 0 ? <Empty>No open deadlines.</Empty> : null}
          <ul className="list">
            {openObligations.slice(0, 5).map((o) => (
              <li key={o.id}>
                <div className="main">
                  <div className="title">{o.title}</div>
                  <div className="meta">{formatDate(o.due_date)}</div>
                </div>
                <StatusBadge status={o.status} />
              </li>
            ))}
          </ul>
          <h3 style={{ marginBlockStart: '1rem' }}>Recent activity</h3>
          <ul className="list">
            {dossier.timeline.slice(0, 5).map((t) => (
              <li key={t.id}>
                <div className="main">
                  <div>{t.summary}</div>
                  <div className="meta">
                    {formatDate(t.occurred_at, true)} · {t.actor_label}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
