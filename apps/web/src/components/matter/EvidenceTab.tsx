'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CERTIFICATE_STATUS_LABELS } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, useAction, useApiQuery } from '@/components/ui';
import type { CertificateView, EvidenceOverview } from '@/components/evidence/types';
import type { TabProps } from './common';
import { SignerPicker, type SignerPick } from './SignaturesTab';
import type { MatterSignatures } from '@/components/signatures/types';

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

function PrepareCertificate({ matterId, data, onDone }: { matterId: string; data: EvidenceOverview; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [docs, setDocs] = useState<string[]>([]);
  const [caseId, setCaseId] = useState(data.courtCases[0]?.id ?? '');
  const [name, setName] = useState('');
  const [position, setPosition] = useState('');
  const [address, setAddress] = useState('');
  const [activities, setActivities] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState(lagosToday);
  const [devices, setDevices] = useState('');
  const [manner, setManner] = useState('');
  const [ok, setOk] = useState(true);
  const [fault, setFault] = useState('');
  const [place, setPlace] = useState('Lagos');
  if (!data.documents.length) return <Empty>Upload the documents to the Matter Vault first.</Empty>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!docs.length) throw new Error('Tick the documents the certificate covers.');
          await api(`matters/${matterId}/evidence/certificates`, {
            body: {
              documentVersionIds: docs,
              courtCaseId: caseId || undefined,
              signatoryName: name,
              signatoryPosition: position,
              signatoryAddress: address || undefined,
              activities,
              periodFrom: from,
              periodTo: to,
              devices,
              manner,
              operatedProperly: ok,
              malfunctionExplanation: ok ? undefined : fault,
              place,
            },
          });
          setDocs([]);
          await onDone();
          return 'Certificate drafted. Read it through, then finalise it to lock the wording.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <fieldset className="field">
        <legend>Documents it covers</legend>
        {data.documents.map((d) => (
          <label key={d.versionId} className="entry-pick">
            <input
              type="checkbox"
              checked={docs.includes(d.versionId)}
              onChange={(ev) => setDocs((p) => (ev.target.checked ? [...p, d.versionId] : p.filter((x) => x !== d.versionId)))}
            />
            <span>
              {d.title} <span className="meta">· {d.fileName}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="form-grid">
        {data.courtCases.length ? (
          <Field label="Case" hint="Puts the court and suit number at the top">
            <select value={caseId} onChange={(e) => setCaseId(e.target.value)}>
              <option value="">No heading</option>
              {data.courtCases.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.suitNumber} · {c.courtName}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Who signs" hint="The person in charge of the device or of the activity, e.g. the client's officer">
          <input required minLength={2} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Their position" hint="e.g. Head of Operations, Okoro Farms Ltd">
          <input required minLength={3} maxLength={300} value={position} onChange={(e) => setPosition(e.target.value)} />
        </Field>
        <Field label="Their address (optional)">
          <input maxLength={500} value={address} onChange={(e) => setAddress(e.target.value)} />
        </Field>
        <Field label="Activities the computer was used for" className="span-2" hint="e.g. the business of Okoro Farms Ltd, including its email">
          <input required minLength={5} maxLength={1000} value={activities} onChange={(e) => setActivities(e.target.value)} />
        </Field>
        <Field label="Used regularly from">
          <input type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Until">
          <input type="date" required value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field label="Devices" className="span-2" hint="Computer, phone, printer: make and model">
          <textarea required minLength={5} maxLength={2000} rows={2} value={devices} onChange={(e) => setDevices(e.target.value)} />
        </Field>
        <Field label="How the documents were produced" className="span-2" hint="e.g. downloaded from the bank's internet banking and saved as PDF">
          <textarea required minLength={10} maxLength={3000} rows={3} value={manner} onChange={(e) => setManner(e.target.value)} />
        </Field>
        <Field label="Signed at (place)">
          <input required minLength={2} maxLength={120} value={place} onChange={(e) => setPlace(e.target.value)} />
        </Field>
      </div>
      <Check label="The computer was working properly throughout" checked={ok} onChange={setOk} />
      {!ok ? (
        <Field label="What went wrong, and why it did not affect the documents">
          <textarea required minLength={10} maxLength={2000} rows={2} value={fault} onChange={(e) => setFault(e.target.value)} />
        </Field>
      ) : null}
      <button className="btn" disabled={action.busy}>
        Draft certificate
      </button>
    </form>
  );
}

/** Sends a final certificate for electronic signature; once signed it becomes the signed copy. */
function ESignCertificate({ matterId, certificateId, onDone }: { matterId: string; certificateId: string; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [open, setOpen] = useState(false);
  const opts = useApiQuery<MatterSignatures>(open ? `matters/${matterId}/signatures` : null);
  const action = useAction({ persist: true });
  const [signers, setSigners] = useState<SignerPick[]>([]);
  const pending = opts.data?.requests.find((r) => r.certificateId === certificateId && r.status === 'PENDING');
  return (
    <details className="disclosure" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Send for electronic signature</summary>
      <div className="body">
        {opts.loading && !opts.data ? <Loading /> : null}
        {pending ? (
          <p className="hint">
            Waiting for signature. Follow it on the <Link href={`/workspace/matters/${matterId}?tab=signatures`}>Signatures</Link> tab.
          </p>
        ) : opts.data ? (
          <>
            <p className="hint">
              LegalOS turns the certificate into a PDF and sends it. Clients sign in their portal. When it is signed, it becomes the
              signed copy. Courts may still ask for a certificate signed in ink; check your court&apos;s practice.
            </p>
            <ActionStatus error={action.error} message={action.message} />
            <SignerPicker data={opts.data} value={signers} onChange={setSigners} />
            <button
              type="button"
              className="btn btn-small"
              disabled={action.busy || !signers.length}
              onClick={() =>
                void action.run(async () => {
                  await api(`matters/${matterId}/evidence/certificates/${certificateId}/signature-request`, { body: { signers } });
                  setSigners([]);
                  await Promise.all([opts.reload(), onDone()]);
                  return 'Certificate sent for signature.';
                })
              }
            >
              Send for signature
            </button>
          </>
        ) : null}
      </div>
    </details>
  );
}

function CertificateActions({ matterId, c, data, onDone }: { matterId: string; c: CertificateView; data: EvidenceOverview; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [signed, setSigned] = useState('');
  const [reason, setReason] = useState('');
  const base = `matters/${matterId}/evidence/certificates/${c.id}`;
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      {c.status === 'DRAFT' ? (
        <button
          type="button"
          className="btn btn-small"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await api(`${base}/finalize`, { body: {} });
              await onDone();
              return 'Certificate finalised and locked. Print it for signature.';
            })
          }
        >
          Finalise and lock
        </button>
      ) : null}
      {c.status === 'FINAL' && !c.signedCopyVersionId ? <ESignCertificate matterId={matterId} certificateId={c.id} onDone={onDone} /> : null}
      {c.status === 'FINAL' && !c.signedCopyVersionId ? (
        <div className="money-row" style={{ justifyContent: 'flex-start', alignItems: 'flex-end' }}>
          <Field label="Signed copy (upload it to Documents first)">
            <select value={signed} onChange={(e) => setSigned(e.target.value)}>
              <option value="">Choose a document…</option>
              {data.documents.map((d) => (
                <option key={d.versionId} value={d.versionId}>
                  {d.title}
                </option>
              ))}
            </select>
          </Field>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={action.busy || !signed}
            onClick={() =>
              void action.run(async () => {
                await api(`${base}/signed-copy`, { body: { documentVersionId: signed } });
                await onDone();
                return 'Signed copy attached.';
              })
            }
          >
            Attach signed copy
          </button>
        </div>
      ) : null}
      {c.status !== 'WITHDRAWN' ? (
        <Disclosure summary="Withdraw">
          <Field label="Reason">
            <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong signatory" />
          </Field>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api(`${base}/withdraw`, { body: { reason } });
                await onDone();
                return 'Certificate withdrawn.';
              })
            }
          >
            Withdraw certificate
          </button>
        </Disclosure>
      ) : null}
    </>
  );
}

function StartBundle({ matterId, data, onDone }: { matterId: string; data: EvidenceOverview; onDone: (id: string) => void }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [title, setTitle] = useState('');
  const [caseId, setCaseId] = useState(data.courtCases[0]?.id ?? '');
  const [prefix, setPrefix] = useState('');
  const [parties, setParties] = useState('');
  const [filedBy, setFiledBy] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ id: string }>(`matters/${matterId}/evidence/bundles`, {
            body: {
              title,
              courtCaseId: caseId || undefined,
              exhibitPrefix: prefix.trim().toUpperCase(),
              parties: parties || undefined,
              filedBy: filedBy || undefined,
            },
          });
          onDone(r.id);
          return 'Bundle started.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Bundle title" className="span-2">
          <input required minLength={3} maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Claimant's bundle of documents" />
        </Field>
        {data.courtCases.length ? (
          <Field label="Case">
            <select value={caseId} onChange={(e) => setCaseId(e.target.value)}>
              <option value="">Not for a court case</option>
              {data.courtCases.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.suitNumber}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Exhibit prefix (optional)" hint="e.g. C gives C1, C2…">
          <input maxLength={4} value={prefix} onChange={(e) => setPrefix(e.target.value)} />
        </Field>
        <Field label="Parties (optional)" className="span-2">
          <input maxLength={500} value={parties} onChange={(e) => setParties(e.target.value)} placeholder="Okoro Farms Ltd v. Lekki Estates Ltd" />
        </Field>
        <Field label="Filed by (optional)" className="span-2">
          <input maxLength={200} value={filedBy} onChange={(e) => setFiledBy(e.target.value)} placeholder="Counsel to the Claimant" />
        </Field>
      </div>
      <button className="btn" disabled={action.busy}>
        Start bundle
      </button>
    </form>
  );
}

export function EvidenceTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<EvidenceOverview>(`matters/${matterId}/evidence`);
  const [opened, setOpened] = useState<string | null>(null);
  const canEdit = can('vault:upload');
  const data = q.data;
  return (
    <>
      <Notice tone="warn">
        LegalOS drafts the certificate from what you enter, following s.84(2) and (4) of the Evidence Act 2011. Settle the
        wording yourself: the Act was amended in 2023 (including on electronic records), and courts&apos; practice differs.
      </Notice>
      {q.error ? <Notice tone="error">{q.error}</Notice> : null}
      {q.loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <section className="card" aria-labelledby="s84-h">
            <h2 id="s84-h">s.84 certificates</h2>
            <p className="hint">
              For computer-generated documents: emails, bank statements, WhatsApp chats, printouts. Each certificate names its
              documents by SHA-256 fingerprint, so it is tied to the exact files in the Matter Vault.
            </p>
            {canEdit ? (
              <Disclosure summary="Prepare a certificate">
                <PrepareCertificate matterId={matterId} data={data} onDone={q.reload} />
              </Disclosure>
            ) : null}
            {data.certificates.length === 0 ? <Empty>No certificates yet.</Empty> : null}
            <ul className="list">
              {data.certificates.map((c) => (
                <li key={c.id} style={{ display: 'block' }}>
                  <div className="money-row">
                    <div className="main">
                      <div className="title">
                        <Link href={`/workspace/matters/${matterId}/evidence/certificates/${c.id}`}>
                          {c.inputs.signatoryName}: {c.documents.length} document{c.documents.length === 1 ? '' : 's'}
                        </Link>
                      </div>
                      <div className="meta">
                        {c.documents.map((d) => d.title).join(' · ')}
                        {c.dated ? ` · dated ${formatDate(`${c.dated}T12:00:00+01:00`)}` : ''}
                        {c.signedCopyVersionId ? ' · signed copy attached' : ''}
                        {c.withdrawnReason ? ` · ${c.withdrawnReason}` : ''}
                      </div>
                    </div>
                    <span className={`badge ${c.status === 'FINAL' ? 'badge-ok' : c.status === 'DRAFT' ? 'badge-warn' : ''}`}>
                      {CERTIFICATE_STATUS_LABELS[c.status]}
                    </span>
                  </div>
                  {canEdit && c.status !== 'WITHDRAWN' ? (
                    <CertificateActions matterId={matterId} c={c} data={data} onDone={q.reload} />
                  ) : null}
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="bundles-h">
            <h2 id="bundles-h">Court bundles</h2>
            <p className="hint">
              Put documents from the Matter Vault in order. LegalOS numbers the exhibits, adds a cover and index, stamps every
              page, puts each s.84 certificate after its exhibit, and keeps the finished PDF in the Matter Vault.
            </p>
            {canEdit ? (
              <Disclosure summary="Start a bundle">
                <StartBundle
                  matterId={matterId}
                  data={data}
                  onDone={(id) => {
                    setOpened(id);
                    void q.reload();
                  }}
                />
              </Disclosure>
            ) : null}
            {opened ? (
              <p>
                <Link className="btn btn-small" href={`/workspace/matters/${matterId}/evidence/bundles/${opened}`}>
                  Add documents to the new bundle
                </Link>
              </p>
            ) : null}
            {data.bundles.length === 0 ? <Empty>No bundles yet.</Empty> : null}
            <ul className="list">
              {data.bundles.map((b) => (
                <li key={b.id}>
                  <div className="main">
                    <div className="title">
                      <Link href={`/workspace/matters/${matterId}/evidence/bundles/${b.id}`}>{b.title}</Link>
                    </div>
                    <div className="meta">
                      {b.items ?? 0} document{b.items === 1 ? '' : 's'}
                      {b.totalPages ? ` · ${b.totalPages} pages` : ''}
                      {b.suitNumber ? ` · ${b.suitNumber}` : ''}
                    </div>
                  </div>
                  <span className={`badge ${b.status === 'FINAL' ? 'badge-ok' : 'badge-warn'}`}>{b.status === 'FINAL' ? 'Final' : 'Draft'}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
