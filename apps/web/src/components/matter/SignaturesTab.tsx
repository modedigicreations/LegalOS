'use client';

import { useState } from 'react';
import { SIGNATURE_EXCLUSIONS_NOTE, SIGNATURE_STATUS_LABELS } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  formatDate,
  saveBase64File,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { SignForm, SignerList } from '@/components/signatures/SignForm';
import type { MatterSignatures, SignatureRequestView, SignedFile } from '@/components/signatures/types';
import type { TabProps } from './common';

export type SignerPick = { kind: 'STAFF'; userId: string } | { kind: 'CLIENT'; partyId: string };

export function SignerPicker({
  data,
  value,
  onChange,
  sharedWith,
}: {
  data: Pick<MatterSignatures, 'staff' | 'clients'>;
  value: SignerPick[];
  onChange: (v: SignerPick[]) => void;
  sharedWith?: 'ALL' | string[] | null;
}) {
  const has = (p: SignerPick) => value.some((v) => (v.kind === 'STAFF' && p.kind === 'STAFF' ? v.userId === p.userId : v.kind === 'CLIENT' && p.kind === 'CLIENT' && v.partyId === p.partyId));
  const toggle = (p: SignerPick, on: boolean) => onChange(on ? [...value, p] : value.filter((v) => !(JSON.stringify(v) === JSON.stringify(p))));
  return (
    <fieldset>
      <legend>Who signs (in the order you tick them)</legend>
      <div className="chips">
        {data.clients.map((c) => {
          const p: SignerPick = { kind: 'CLIENT', partyId: c.partyId };
          const visible = !sharedWith || sharedWith === 'ALL' || sharedWith.includes(c.partyRole);
          return (
            <Check
              key={c.partyId}
              label={`${c.name} (client${visible ? '' : ', document not shared with them'})`}
              checked={has(p)}
              disabled={!visible && !has(p)}
              onChange={(on) => toggle(p, on)}
            />
          );
        })}
        {data.staff.map((s) => {
          const p: SignerPick = { kind: 'STAFF', userId: s.userId };
          return <Check key={s.userId} label={`${s.name} (firm)`} checked={has(p)} onChange={(on) => toggle(p, on)} />;
        })}
      </div>
      {value.length ? (
        <p className="hint">
          Order:{' '}
          {value
            .map((v) => (v.kind === 'STAFF' ? data.staff.find((s) => s.userId === v.userId)?.name : data.clients.find((c) => c.partyId === v.partyId)?.name))
            .join(' → ')}
        </p>
      ) : null}
    </fieldset>
  );
}

function NewRequest({ matterId, data, onDone }: { matterId: string; data: MatterSignatures; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [versionId, setVersionId] = useState('');
  const [signers, setSigners] = useState<SignerPick[]>([]);
  const [sequential, setSequential] = useState(false);
  const [message, setMessage] = useState('');
  const doc = data.documents.find((d) => d.versionId === versionId);
  if (!data.documents.length) return <Empty>Upload a PDF to Documents first. Only PDFs can be signed.</Empty>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!signers.length) throw new Error('Tick at least one person to sign.');
          await api(`matters/${matterId}/signatures`, {
            body: { documentVersionId: versionId, signers, sequential, message: message.trim() || undefined },
          });
          setVersionId('');
          setSigners([]);
          setMessage('');
          await onDone();
          return 'Sent for signature. Clients see it under “To sign” in their portal.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Notice tone="warn">{SIGNATURE_EXCLUSIONS_NOTE}</Notice>
      <Field label="Document (PDF)">
        <select required value={versionId} onChange={(e) => setVersionId(e.target.value)}>
          <option value="">Choose a document…</option>
          {data.documents.map((d) => (
            <option key={d.versionId} value={d.versionId}>
              {d.title} · v{d.versionNo}
            </option>
          ))}
        </select>
      </Field>
      <SignerPicker data={data} value={signers} onChange={setSigners} sharedWith={doc?.sharedWith ?? null} />
      <Check label="Sign in this order (each person waits for the one before)" checked={sequential} onChange={setSequential} />
      <Field label="Message to signers (optional)">
        <textarea maxLength={1000} rows={2} value={message} onChange={(e) => setMessage(e.target.value)} />
      </Field>
      <button className="btn" disabled={action.busy}>
        Send for signature
      </button>
    </form>
  );
}

export function RequestItem({
  matterId,
  r,
  consentText,
  canManage,
  onDone,
}: {
  matterId: string;
  r: SignatureRequestView;
  consentText: string;
  canManage: boolean;
  onDone: () => Promise<void>;
}) {
  const { api, profile } = useSession();
  const action = useAction({ persist: true });
  const [reason, setReason] = useState('');
  const base = `matters/${matterId}/signatures/${r.id}`;
  const allSigned = r.signers.every((s) => s.status === 'SIGNED');
  const badge = r.status === 'COMPLETED' ? 'badge-ok' : r.status === 'PENDING' ? 'badge-warn' : 'badge-danger';
  return (
    <li style={{ display: 'block' }} data-testid="signature-request">
      <div className="money-row">
        <div className="main">
          <div className="title">{r.title}</div>
          <div className="meta">
            Sent {formatDate(r.createdAt)}
            {r.sequential ? ' · in order' : ''}
            {r.completedAt ? ` · signed ${formatDate(r.completedAt, true)}` : ''}
            {r.closedReason ? ` · ${r.closedReason}` : ''}
          </div>
          {r.message ? <div className="meta">“{r.message}”</div> : null}
        </div>
        <span className={`badge ${badge}`}>{SIGNATURE_STATUS_LABELS[r.status]}</span>
      </div>
      <SignerList request={r} />
      <ActionStatus error={action.error} message={action.message} />
      <div className="row-actions">
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              const f = await api<SignedFile>(`${base}/download`);
              saveBase64File(f.fileName, f.mimeType, f.contentBase64);
            })
          }
        >
          {r.status === 'COMPLETED' ? 'Download signed PDF' : 'Download PDF'}
        </button>
        {canManage && r.status === 'PENDING' && allSigned ? (
          <button
            type="button"
            className="btn btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api(`${base}/complete`, { body: {} });
                await onDone();
                return 'Signed PDF saved to the Matter Vault.';
              })
            }
          >
            Finish
          </button>
        ) : null}
      </div>
      {r.myTurn ? (
        <SignForm
          request={r}
          consentText={consentText}
          staff
          defaultName={profile?.user.fullName ?? ''}
          loadDocument={() => api<SignedFile>(`${base}/download`)}
          onSign={async (body) => {
            const res = await api<{ completed: boolean }>(`${base}/sign`, { body });
            await onDone();
            return res.completed ? 'Signed. Everyone has signed; the signed PDF is in the Matter Vault.' : 'Signed. Waiting for the others.';
          }}
          onDecline={async (why) => {
            await api(`${base}/decline`, { body: { reason: why } });
            await onDone();
            return 'You declined to sign.';
          }}
        />
      ) : r.mySignerId && r.status === 'PENDING' && r.signers.find((s) => s.id === r.mySignerId)?.status === 'PENDING' ? (
        <p className="hint">You sign after the people before you.</p>
      ) : null}
      {canManage && r.status === 'PENDING' ? (
        <Disclosure summary="Cancel this request">
          <Field label="Reason">
            <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={action.busy || reason.trim().length < 3}
            onClick={() =>
              void action.run(async () => {
                await api(`${base}/cancel`, { body: { reason } });
                await onDone();
                return 'Request cancelled.';
              })
            }
          >
            Cancel request
          </button>
        </Disclosure>
      ) : null}
    </li>
  );
}

export function SignaturesTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<MatterSignatures>(`matters/${matterId}/signatures`);
  const canManage = can('vault:upload');
  const data = q.data;
  return (
    <>
      {q.error ? <Notice tone="error">{q.error}</Notice> : null}
      {q.loading && !data ? <Loading /> : null}
      {data ? (
        <section className="card" aria-labelledby="sig-h">
          <h2 id="sig-h">Electronic signatures</h2>
          <p className="hint">
            Send a PDF from the Matter Vault to clients and colleagues to sign. When everyone has signed, LegalOS adds a signing
            certificate and saves the signed PDF as a new version of the document.
          </p>
          {canManage ? (
            <Disclosure summary="Send a document for signature">
              <NewRequest matterId={matterId} data={data} onDone={q.reload} />
            </Disclosure>
          ) : null}
          {data.requests.length === 0 ? <Empty>No signature requests yet.</Empty> : null}
          <ul className="list" data-testid="signature-requests">
            {data.requests.map((r) => (
              <RequestItem key={r.id} matterId={matterId} r={r} consentText={data.consentText} canManage={canManage} onDone={q.reload} />
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
