'use client';

import { formatDate, useApiQuery } from '@/components/ui';
import { day, type PortalCac as View } from './types';

/** The client's companies and where their CAC filings stand. Hidden unless the firm shares it. */
export function PortalCac({ matterId }: { matterId: string }) {
  const { data } = useApiQuery<View>(`portal/matters/${matterId}/cac`);
  if (!data?.entities.length) return null;
  return (
    <>
      {data.entities.map((e) => (
        <section key={e.id} className="card" aria-labelledby={`pcac-${e.id}`} data-testid="portal-cac">
          <h2 id={`pcac-${e.id}`}>{e.name}: CAC filings</h2>
          <p className="meta">{e.registrationNumber}</p>
          <ul className="list">
            {e.filings.slice(0, 12).map((f, i) => (
              <li key={`${f.title}-${i}`}>
                <div className="main">
                  <div className="title">{f.title}</div>
                  <div className="meta">
                    {f.status === 'FILED' && f.filedOn ? `Filed ${formatDate(day(f.filedOn))}` : `Due ${formatDate(day(f.dueDate))}`}
                  </div>
                </div>
                <span className={`badge ${f.status === 'FILED' ? 'badge-ok' : f.overdue ? 'badge-danger' : 'badge-warn'}`}>
                  {f.status === 'FILED' ? 'Filed' : f.overdue ? 'Overdue' : 'Due'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
