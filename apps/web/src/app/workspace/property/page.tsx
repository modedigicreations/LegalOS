'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Empty, Loading, Notice, formatDate, useApiQuery } from '@/components/ui';
import { ProgressBar, day, type Pipeline, type PipelineRow } from '@/components/property/types';

type Filter = 'ALL' | 'OVERDUE' | 'STALLED' | 'COMPLETE';

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'OVERDUE', label: 'Overdue' },
  { id: 'STALLED', label: 'No progress in 30 days' },
  { id: 'COMPLETE', label: 'Complete' },
];

const keep = (f: Filter, r: PipelineRow) =>
  f === 'ALL' ||
  (f === 'OVERDUE' && !!r.nextDeadline?.overdue) ||
  (f === 'STALLED' && r.current !== null && r.idleDays >= 30) ||
  (f === 'COMPLETE' && r.current === null);

export default function PropertyPipelinePage() {
  const { data, error, loading } = useApiQuery<Pipeline>('property/pipeline');
  const [filter, setFilter] = useState<Filter>('ALL');
  const [step, setStep] = useState('');
  const rows = (data?.matters ?? []).filter((r) => keep(filter, r) && (!step || r.current === step));
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Property completions</h1>
          <p>Where every open conveyance stands, from accepted offer to registered title.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="stats" data-testid="pipeline-stats">
            <div className="stat">
              <div className="value">{data.matters.length}</div>
              <div className="label">Open property matters</div>
            </div>
            <div className="stat">
              <div className="value">{data.overdue}</div>
              <div className="label">With an overdue step</div>
            </div>
            <div className="stat">
              <div className="value">{data.stalled}</div>
              <div className="label">No progress in 30 days</div>
            </div>
            <div className="stat">
              <div className="value">{data.complete}</div>
              <div className="label">All steps done</div>
            </div>
          </div>

          <section className="card" aria-labelledby="pipe-h">
            <h2 id="pipe-h">Matters</h2>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="pipe-filter">Show</label>
                <select id="pipe-filter" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
                  {FILTERS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="pipe-step">Waiting on</label>
                <select id="pipe-step" value={step} onChange={(e) => setStep(e.target.value)}>
                  <option value="">Any step</option>
                  {data.byStep
                    .filter((s) => s.count > 0)
                    .map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.label} ({s.count})
                      </option>
                    ))}
                </select>
              </div>
            </div>
            {rows.length === 0 ? <Empty>No matters to show.</Empty> : null}
            <ul className="list" data-testid="pipeline">
              {rows.map((r) => (
                <li key={r.matterId} style={{ display: 'block' }}>
                  <div className="money-row">
                    <div className="main">
                      <div className="title">
                        <Link href={`/workspace/matters/${r.matterId}?tab=completion`}>{r.title}</Link>
                      </div>
                      <div className="meta">
                        {r.reference}
                        {r.address ? ` · ${r.address}` : ''}
                      </div>
                      <div className="meta">
                        {r.current ? `Next: ${r.currentLabel}` : 'All steps done'} · {r.progress.done}/{r.progress.applicable}
                        {r.lastStepOn ? ` · last step ${formatDate(day(r.lastStepOn))}` : ' · nothing recorded yet'}
                        {r.current && r.idleDays >= 30 ? ` · ${r.idleDays} days without progress` : ''}
                        {r.targetCompletionDate ? ` · target ${formatDate(day(r.targetCompletionDate))}` : ''}
                      </div>
                    </div>
                    {r.nextDeadline ? (
                      <span className={`badge ${r.nextDeadline.overdue ? 'badge-danger' : 'badge-warn'}`}>
                        {r.nextDeadline.overdue ? 'Overdue' : 'Due'} {formatDate(day(r.nextDeadline.dueDate))}
                      </span>
                    ) : null}
                  </div>
                  <ProgressBar done={r.progress.done} applicable={r.progress.applicable} label={`${r.title} progress`} />
                  {r.nextDeadline ? (
                    <p className="meta">
                      {r.nextDeadline.label}: {r.nextDeadline.basis}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
