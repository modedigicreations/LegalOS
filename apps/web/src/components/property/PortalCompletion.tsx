'use client';

import { formatDate, useApiQuery } from '@/components/ui';
import { ProgressBar, day, type PortalCompletion as View } from './types';

/** The client's view: steps and dates only. Hidden when the firm turns sharing off. */
export function PortalCompletion({ matterId }: { matterId: string }) {
  const { data } = useApiQuery<View>(`portal/matters/${matterId}/completion`);
  if (!data?.shared || !data.steps || !data.progress) return null;
  return (
    <section className="card" aria-labelledby="pc-h" data-testid="portal-completion">
      <h2 id="pc-h">Progress on your property</h2>
      <p>
        {data.progress.done} of {data.progress.applicable} steps done
        {data.targetCompletionDate ? ` · target ${formatDate(day(data.targetCompletionDate))}` : ''}
      </p>
      <ProgressBar done={data.progress.done} applicable={data.progress.applicable} label="Progress" />
      <ol className="steps">
        {data.steps.map((s) => (
          <li key={s.code} className={`step step-${s.status.toLowerCase()}${s.code === data.current ? ' step-current' : ''}`}>
            <div className="title">{s.label}</div>
            <div className="meta">
              {s.status === 'DONE' && s.doneOn ? `Done ${formatDate(day(s.doneOn))}` : s.code === data.current ? 'In progress' : 'Not yet'}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
