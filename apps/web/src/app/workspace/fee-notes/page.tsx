'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Empty, Field, Loading, Notice, formatMoney, useApiQuery } from '@/components/ui';
import { day, feeNoteBadge, type FeeNoteView } from '@/components/feenotes/FeeNoteDocument';

interface ListData {
  today: string;
  notes: Array<FeeNoteView & { matter: { id: string; referenceCode: string; title: string } }>;
  aged: Array<{ currency: string; current: number; d1_30: number; d31_60: number; d61_90: number; d90plus: number; whtAwaited: number }>;
}

const FILTERS = {
  open: 'Not yet paid',
  overdue: 'Overdue',
  wht: 'Awaiting WHT credit note',
  all: 'All',
} as const;

export default function FeeNotesPage() {
  const { data, error, loading } = useApiQuery<ListData>('fee-notes');
  const [filter, setFilter] = useState<keyof typeof FILTERS>('open');
  const rows = (data?.notes ?? []).filter((n) => {
    if (filter === 'all') return true;
    if (filter === 'overdue') return n.daysOverdue > 0;
    if (filter === 'wht') return n.status === 'AWAITING_WHT_CREDIT';
    return n.status !== 'PAID' && n.status !== 'CANCELLED';
  });
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Fee notes</h1>
          <p>Every bill the firm has issued, what is still owed and for how long.</p>
        </div>
        <div className="side">
          <Link className="btn btn-secondary btn-small" href="/workspace/fee-notes/settings">
            Settings
          </Link>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <section className="card" aria-labelledby="aged-h">
            <h2 id="aged-h">Owed to the firm</h2>
            {data.aged.length === 0 ? <Empty>Nothing owed. Every fee note is paid.</Empty> : null}
            {data.aged.map((a) => (
              <div key={a.currency} className="aged" data-testid="aged-debtors">
                {(
                  [
                    ['Not yet due', a.current],
                    ['1–30 days late', a.d1_30],
                    ['31–60 days', a.d31_60],
                    ['61–90 days', a.d61_90],
                    ['Over 90 days', a.d90plus],
                    ['WHT credit notes awaited', a.whtAwaited],
                  ] as const
                ).map(([label, v]) => (
                  <div key={label} className="stat">
                    <span className="value">{formatMoney(v, a.currency)}</span>
                    <span className="label">{label}</span>
                  </div>
                ))}
              </div>
            ))}
          </section>
          <section className="card" aria-labelledby="list-h">
            <h2 id="list-h">Fee notes</h2>
            <Field label="Show">
              <select value={filter} onChange={(e) => setFilter(e.target.value as keyof typeof FILTERS)}>
                {Object.entries(FILTERS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </Field>
            {rows.length === 0 ? <Empty>None.</Empty> : null}
            <ul className="list">
              {rows.map((n) => (
                <li key={n.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={`/workspace/fee-notes/${n.matter.id}/${n.id}`}>{n.number}</Link> · {n.billToName}
                    </div>
                    <div className="meta">
                      {formatMoney(n.totalMinor, n.currency)}
                      {n.status !== 'PAID' && n.status !== 'CANCELLED' ? ` · ${formatMoney(n.outstandingMinor, n.currency)} due` : ''} · due{' '}
                      {day(n.dueDate)} · {n.matter.referenceCode}
                    </div>
                  </div>
                  {feeNoteBadge(n)}
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
