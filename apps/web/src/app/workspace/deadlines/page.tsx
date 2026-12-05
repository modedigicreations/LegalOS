'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ObligationStatusSchema } from '@legalos/contracts';
import type { ObligationItem } from '@/lib/client/types';
import { DueLabel, Empty, Field, Loading, Notice, Options, formatDate, humanize, useApiQuery } from '@/components/ui';

export default function DeadlinesPage() {
  const [status, setStatus] = useState('');
  const [within, setWithin] = useState('90');
  const { data, error, loading } = useApiQuery<{ obligations: ObligationItem[] }>('obligations', {
    status: status || undefined,
    dueWithinDays: within || undefined,
  });
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Deadlines</h1>
          <p>Filings, renewals, consents, hearings and payment dates across every matter you can see.</p>
        </div>
      </div>
      <div className="card">
        <div className="form-grid">
          <Field label="Status">
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any</option>
              <Options values={ObligationStatusSchema.options} />
            </select>
          </Field>
          <Field label="Due within">
            <select value={within} onChange={(e) => setWithin(e.target.value)}>
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">A year</option>
              <option value="">Any time</option>
            </select>
          </Field>
        </div>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {loading && !data ? <Loading /> : null}
        {data && data.obligations.length === 0 ? <Empty>Nothing matches.</Empty> : null}
        <ul className="list">
          {(data?.obligations ?? []).map((o) => (
            <li key={o.id}>
              <Link className="main row-link" href={`/workspace/matters/${o.matterId}?tab=deadlines`}>
                <div className="title">{o.title}</div>
                <div className="meta">
                  {o.matterReference} · {o.matterTitle}
                </div>
                <div className="meta">
                  {humanize(o.obligationType)} · {formatDate(o.dueDate)}
                  {o.responsibleName ? ` · ${o.responsibleName}` : ''}
                </div>
              </Link>
              <div className="side">
                <DueLabel days={o.daysRemaining} status={o.status} />
              </div>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
