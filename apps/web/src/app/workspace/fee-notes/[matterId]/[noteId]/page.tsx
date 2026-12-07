'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Loading, Notice, useApiQuery } from '@/components/ui';
import { FeeNoteDocument, type FeeNoteDoc } from '@/components/feenotes/FeeNoteDocument';

export default function FeeNotePage() {
  const { matterId, noteId } = useParams<{ matterId: string; noteId: string }>();
  const { data, error, loading } = useApiQuery<FeeNoteDoc>(`matters/${matterId}/fee-notes/${noteId}`);
  return (
    <>
      <p className="crumbs">
        <Link href={`/workspace/matters/${matterId}?tab=fees`}>← Matter fees</Link>
      </p>
      <div className="page-head no-print">
        <div>
          <h1 id="main-heading">{data ? `Fee note ${data.note.number}` : 'Fee note'}</h1>
        </div>
        <div className="side">
          <button type="button" className="btn btn-secondary btn-small" onClick={() => window.print()}>
            Print or save as PDF
          </button>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          {data.unappliedOnlineMinor ? (
            <div className="no-print">
              <Notice tone="warn">Some money paid online came in after this fee note was settled. Refund it to the client.</Notice>
            </div>
          ) : null}
          <FeeNoteDocument doc={data} />
        </>
      ) : null}
    </>
  );
}
