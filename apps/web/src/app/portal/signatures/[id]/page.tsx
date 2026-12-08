'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { SIGNATURE_STATUS_LABELS } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Loading, Notice, formatDate, saveBase64File, useAction, useApiQuery } from '@/components/ui';
import { SignForm, SignerList } from '@/components/signatures/SignForm';
import type { SignatureRequestView, SignedFile } from '@/components/signatures/types';

export default function PortalSignPage() {
  const { id } = useParams<{ id: string }>();
  const { api, profile } = useSession();
  const q = useApiQuery<{ request: SignatureRequestView; consentText: string }>(`portal/signatures/${id}`);
  const dl = useAction();
  const r = q.data?.request;
  return (
    <>
      <p className="crumbs">
        <Link href="/portal/signatures">← Documents to sign</Link>
      </p>
      {q.error ? <Notice tone="error">{q.error}</Notice> : null}
      {q.loading && !q.data ? <Loading /> : null}
      {r ? (
        <>
          <div className="page-head">
            <div>
              <h1 id="main-heading">{r.title}</h1>
              <p>
                {r.firmName} · {r.matterReference} · sent {formatDate(r.createdAt)}
              </p>
            </div>
            <span className={`badge ${r.status === 'COMPLETED' ? 'badge-ok' : r.status === 'PENDING' ? 'badge-warn' : 'badge-danger'}`}>
              {SIGNATURE_STATUS_LABELS[r.status]}
            </span>
          </div>
          {r.message ? <Notice tone="ok">Message from your lawyer: {r.message}</Notice> : null}
          {r.closedReason ? <Notice tone="warn">{r.closedReason}</Notice> : null}
          <section className="card" aria-labelledby="who-h">
            <h2 id="who-h">Signers</h2>
            <SignerList request={r} />
            {r.status === 'COMPLETED' ? (
              <>
                <ActionStatus error={dl.error} message={null} />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={dl.busy}
                  onClick={() =>
                    void dl.run(async () => {
                      const f = await api<SignedFile>(`portal/signatures/${id}/document`);
                      saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                    })
                  }
                >
                  Download the signed PDF
                </button>
              </>
            ) : null}
          </section>
          {r.myTurn ? (
            <section className="card" aria-labelledby="sign-h">
              <h2 id="sign-h">Review and sign</h2>
              <SignForm
                request={r}
                consentText={q.data!.consentText}
                staff={false}
                defaultName={profile?.user.fullName ?? ''}
                loadDocument={() => api<SignedFile>(`portal/signatures/${id}/document`)}
                onSign={async (body) => {
                  const res = await api<{ completed: boolean }>(`portal/signatures/${id}/sign`, { body });
                  await q.reload();
                  return res.completed ? 'Signed. Everyone has signed, and the signed PDF is ready.' : 'Signed. Thank you.';
                }}
                onDecline={async (reason) => {
                  await api(`portal/signatures/${id}/decline`, { body: { reason } });
                  await q.reload();
                  return 'You declined to sign. Your lawyer has been told.';
                }}
              />
            </section>
          ) : r.status === 'PENDING' && r.myStatus === 'PENDING' ? (
            <Notice tone="warn">You can sign once the people before you have signed.</Notice>
          ) : null}
        </>
      ) : null}
    </>
  );
}
