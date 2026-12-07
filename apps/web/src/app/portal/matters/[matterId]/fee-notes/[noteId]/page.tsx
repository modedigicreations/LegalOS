'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { FeeNoteDocument, type FeeNoteDoc } from '@/components/feenotes/FeeNoteDocument';
import { Loading, Notice, useApiQuery } from '@/components/ui';

export default function PortalFeeNote() {
  const { matterId, noteId } = useParams<{ matterId: string; noteId: string }>();
  const { data, error, loading } = useApiQuery<FeeNoteDoc>(`portal/matters/${matterId}/fee-notes/${noteId}`);
  return (
    <>
      <p className="crumbs no-print">
        <Link href={`/portal/matters/${matterId}`}>← Back to the matter</Link>
      </p>
      <div className="page-head no-print">
        <div>
          <h1 id="main-heading">{data ? `Fee note ${data.note.number}` : 'Fee note'}</h1>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="no-print" style={{ marginBottom: '1rem' }}>
            <button type="button" className="btn btn-secondary btn-small" onClick={() => window.print()}>
              Print or save as PDF
            </button>
          </div>
          <FeeNoteDocument doc={data} />
        </>
      ) : null}
    </>
  );
}
