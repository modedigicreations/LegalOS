'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Disclosure, Empty, Field, Loading, Notice, formatDate, saveBase64File, useAction, useApiQuery } from '@/components/ui';
import { shortHash, type BundleDetail, type EvidenceOverview } from '@/components/evidence/types';

interface PdfFile {
  fileName: string;
  mimeType: string;
  contentBase64: string;
  totalPages?: number;
}

function AddDocument({ matterId, bundleId, detail, overview, onDone }: {
  matterId: string;
  bundleId: string;
  detail: BundleDetail;
  overview: EvidenceOverview;
  onDone: () => Promise<void>;
}) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const used = new Set(detail.items.map((i) => i.document.versionId));
  const choices = overview.documents.filter((d) => !used.has(d.versionId));
  const [versionId, setVersionId] = useState('');
  const [description, setDescription] = useState('');
  const [date, setDate] = useState('');
  const [certId, setCertId] = useState('');
  const doc = choices.find((d) => d.versionId === versionId);
  const certs = overview.certificates.filter((c) => c.status === 'FINAL' && c.documents.some((d) => d.versionId === versionId));
  if (!choices.length) return <Empty>Every document in the Matter Vault is already in this bundle.</Empty>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/evidence/bundles/${bundleId}/items`, {
            body: {
              documentVersionId: versionId,
              description: description || undefined,
              documentDate: date || undefined,
              certificateId: certId || undefined,
            },
          });
          setVersionId('');
          setDescription('');
          setDate('');
          setCertId('');
          await onDone();
          return 'Added to the bundle.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Document" className="span-2">
          <select
            required
            value={versionId}
            onChange={(e) => {
              setVersionId(e.target.value);
              setCertId('');
              setDescription(choices.find((d) => d.versionId === e.target.value)?.title ?? '');
            }}
          >
            <option value="">Choose a document…</option>
            {choices.map((d) => (
              <option key={d.versionId} value={d.versionId}>
                {d.title}
                {overview.bundleMimeTypes.includes(d.mimeType) ? '' : ' (Word: save as PDF first)'}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description in the index" className="span-2">
          <input maxLength={300} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="Date of the document (optional)">
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        {doc ? (
          <Field label="s.84 certificate" hint={certs.length ? undefined : 'No final certificate covers this document'}>
            <select value={certId} onChange={(e) => setCertId(e.target.value)} disabled={!certs.length}>
              <option value="">None</option>
              {certs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.inputs.signatoryName} ({c.documents.length} docs)
                </option>
              ))}
            </select>
          </Field>
        ) : null}
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Add to bundle
      </button>
    </form>
  );
}

export default function BundlePage() {
  const { matterId, id } = useParams<{ matterId: string; id: string }>();
  const { api } = useSession();
  const can = useCan();
  const q = useApiQuery<BundleDetail>(`matters/${matterId}/evidence/bundles/${id}`);
  const overview = useApiQuery<EvidenceOverview>(`matters/${matterId}/evidence`);
  const action = useAction({ persist: true });
  const d = q.data;
  const draft = d?.bundle.status === 'DRAFT';
  const canEdit = can('vault:upload') && draft;
  const reload = async () => {
    await Promise.all([q.reload(), overview.reload()]);
  };
  const item = (itemId: string, body: unknown, done: string) =>
    action.run(async () => {
      await api(`matters/${matterId}/evidence/bundles/${id}/items/${itemId}`, { method: 'PATCH', body });
      await reload();
      return done;
    });
  return (
    <>
      <p className="crumbs">
        <Link href={`/workspace/matters/${matterId}?tab=evidence`}>← Evidence & bundles</Link>
      </p>
      {q.error ? <Notice tone="error">{q.error}</Notice> : null}
      {q.loading && !d ? <Loading /> : null}
      {d ? (
        <>
          <div className="page-head">
            <div>
              <h1 id="main-heading">{d.bundle.title}</h1>
              <p>
                {[d.bundle.courtName, d.bundle.suitNumber, d.bundle.parties].filter(Boolean).join(' · ') || 'Not for a court case'}
              </p>
            </div>
            <span className={`badge ${draft ? 'badge-warn' : 'badge-ok'}`}>{draft ? 'Draft' : 'Final'}</span>
          </div>
          <ActionStatus error={action.error} message={action.message} />

          {!draft ? (
            <section className="card" data-testid="bundle-final">
              <h2>Finished bundle</h2>
              <p>
                {d.bundle.totalPages} pages · finalised {formatDate(d.bundle.finalizedAt, true)}. Kept in the Matter Vault
                (Documents) and cannot change.
              </p>
              <p className="meta">PDF SHA-256 {d.bundle.outputSha256 ? shortHash(d.bundle.outputSha256) : ''}</p>
              <button
                type="button"
                className="btn btn-small"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    const f = await api<PdfFile>(`matters/${matterId}/evidence/bundles/${id}/download`);
                    saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                  })
                }
              >
                Download PDF
              </button>
            </section>
          ) : null}

          <section className="card" aria-labelledby="items-h">
            <h2 id="items-h">Exhibits ({d.items.length})</h2>
            {d.items.length === 0 ? <Empty>No documents yet.</Empty> : null}
            <ol className="list" data-testid="bundle-items">
              {d.items.map((i, k) => (
                <li key={i.id} style={{ display: 'block' }}>
                  <div className="money-row">
                    <div className="main">
                      <div className="title">
                        <strong>{i.label}</strong> · {i.description}
                      </div>
                      <div className="meta">
                        {i.document.fileName}
                        {i.documentDate ? ` · ${formatDate(`${i.documentDate}T12:00:00+01:00`)}` : ''}
                        {i.pageFrom ? ` · pages ${i.pageFrom}${i.pageTo !== i.pageFrom ? `–${i.pageTo}` : ''}` : ''}
                        {i.certificateId ? ' · with s.84 certificate' : ''}
                      </div>
                    </div>
                  </div>
                  {canEdit ? (
                    <div className="money-row" style={{ justifyContent: 'flex-start' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        disabled={action.busy || k === 0}
                        aria-label={`Move ${i.label} up`}
                        onClick={() => void item(i.id, { move: 'UP' }, `${i.description} moved up.`)}
                      >
                        ↑ Up
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        disabled={action.busy || k === d.items.length - 1}
                        aria-label={`Move ${i.label} down`}
                        onClick={() => void item(i.id, { move: 'DOWN' }, `${i.description} moved down.`)}
                      >
                        ↓ Down
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        disabled={action.busy}
                        onClick={() =>
                          void action.run(async () => {
                            await api(`matters/${matterId}/evidence/bundles/${id}/items/${i.id}`, { method: 'DELETE' });
                            await reload();
                            return `${i.description} taken out. Exhibits renumbered.`;
                          })
                        }
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ol>
            {canEdit && overview.data ? (
              <Disclosure summary="Add a document">
                <AddDocument matterId={matterId} bundleId={id} detail={d} overview={overview.data} onDone={reload} />
              </Disclosure>
            ) : null}
          </section>

          {draft && d.items.length ? (
            <section className="card">
              <h2>Check and finish</h2>
              <p className="hint">
                Download the draft (marked DRAFT on every page) and read it through. Finishing builds the final PDF, keeps it in
                the Matter Vault and locks the bundle. To change it afterwards, start a new bundle.
              </p>
              <div className="money-row" style={{ justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      const f = await api<PdfFile>(`matters/${matterId}/evidence/bundles/${id}/preview`, { body: {} });
                      saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                      return `Draft downloaded: ${f.totalPages} pages.`;
                    })
                  }
                >
                  Download draft
                </button>
                {can('vault:upload') ? (
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        const r = await api<{ totalPages: number }>(`matters/${matterId}/evidence/bundles/${id}/finalize`, { body: {} });
                        await reload();
                        return `Bundle finished: ${r.totalPages} pages, saved to the Matter Vault.`;
                      })
                    }
                  >
                    Finish bundle
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
