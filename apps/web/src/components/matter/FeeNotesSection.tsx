'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { BILL_TO_LABELS, PAYMENT_METHOD_LABELS, type BillToType } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Disclosure, Empty, Field, Loading, Notice, formatMoney, toMinor, useAction, useApiQuery } from '@/components/ui';
import { day, feeNoteBadge, type FeeNoteDoc, type FeeNoteView, type PaymentNoticeView } from '@/components/feenotes/FeeNoteDocument';
import { VersionSelect, type Dossier } from './common';

export interface MatterFeeNotes {
  currency: string;
  settings: {
    vatRegistered: boolean;
    vatRateBp: number;
    whtRateBp: number;
    defaultDueDays: number;
    paystackConfigured: boolean;
    bankAccountsForCurrency: number;
  };
  notices: PaymentNoticeView[];
  suggestedBillTo: { name: string; email: string } | null;
  notes: FeeNoteView[];
  unbilled: Array<{ id: string; kind: 'FEE' | 'DISBURSEMENT'; description: string; workDate: string; amountMinor: number; currency: string }>;
}

interface Totals {
  feesMinor: number;
  disbursementsMinor: number;
  vatMinor: number;
  totalMinor: number;
  whtMinor: number;
  cashDueMinor: number;
}

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

function PrepareFeeNote({ matterId, data, onDone }: { matterId: string; data: MatterFeeNotes; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [picked, setPicked] = useState<string[]>(() => data.unbilled.map((e) => e.id));
  const [name, setName] = useState(data.suggestedBillTo?.name ?? '');
  const [email, setEmail] = useState(data.suggestedBillTo?.email ?? '');
  const [address, setAddress] = useState('');
  const [type, setType] = useState<BillToType>('INDIVIDUAL');
  const [issueDate, setIssueDate] = useState(lagosToday);
  const [dueDays, setDueDays] = useState(String(data.settings.defaultDueDays));
  const [notes, setNotes] = useState('');
  const [totals, setTotals] = useState<Totals | null>(null);
  const live = picked.filter((id) => data.unbilled.some((e) => e.id === id));
  const key = `${live.join(',')}|${type}`;

  useEffect(() => {
    let stale = false;
    if (!live.length) {
      setTotals(null);
      return;
    }
    void api<Totals>(`matters/${matterId}/fee-notes/preview`, { body: { feeEntryIds: live, billToType: type } })
      .then((t) => {
        if (!stale) setTotals(t);
      })
      .catch(() => {
        if (!stale) setTotals(null);
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, api, matterId]);

  if (!data.unbilled.length) return <Empty>No unbilled, billable entries on this matter.</Empty>;
  const money = (v: number) => formatMoney(v, data.currency);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!live.length) throw new Error('Tick at least one entry.');
          const r = await api<{ number: string; totalMinor: number }>(`matters/${matterId}/fee-notes`, {
            body: {
              feeEntryIds: live,
              billToName: name,
              billToEmail: email || undefined,
              billToAddress: address || undefined,
              billToType: type,
              issueDate,
              dueDays: Number(dueDays),
              notes: notes || undefined,
            },
          });
          await onDone();
          return `Fee note ${r.number} issued for ${money(r.totalMinor)}.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      {!data.settings.bankAccountsForCurrency ? (
        <Notice tone="warn">
          The firm has no {data.currency} bank account in <Link href="/workspace/fee-notes/settings">fee note settings</Link>,
          so this fee note won&apos;t show the client where to pay.
        </Notice>
      ) : null}
      <fieldset className="field">
        <legend>What to bill</legend>
        {data.unbilled.map((e) => (
          <label key={e.id} className="entry-pick">
            <input
              type="checkbox"
              checked={picked.includes(e.id)}
              onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, e.id] : p.filter((x) => x !== e.id)))}
            />
            <span>
              {e.description} · <strong>{money(e.amountMinor)}</strong>
              <span className="meta">
                {' '}
                · {e.kind === 'FEE' ? 'Fee' : 'Disbursement'} · {day(e.workDate)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="form-grid">
        <Field label="Bill to">
          <input required minLength={2} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Client is">
          <select value={type} onChange={(e) => setType(e.target.value as BillToType)}>
            {Object.entries(BILL_TO_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Email (optional)">
          <input type="email" maxLength={200} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Address (optional)">
          <textarea maxLength={500} rows={2} value={address} onChange={(e) => setAddress(e.target.value)} />
        </Field>
        <Field label="Date of the fee note">
          <input type="date" required max={lagosToday()} value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />
        </Field>
        <Field label="Days to pay">
          <input type="number" min={0} max={120} required value={dueDays} onChange={(e) => setDueDays(e.target.value)} />
        </Field>
        <Field label="Note on the fee note (optional)" className="span-2">
          <textarea maxLength={1000} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
      {totals ? (
        <div className="next-date" data-testid="fee-note-preview" aria-live="polite">
          <div className="title">Total {money(totals.totalMinor)}</div>
          <div className="meta">
            Fees {money(totals.feesMinor)}
            {data.settings.vatRegistered ? ` + VAT ${money(totals.vatMinor)}` : ' (firm not VAT-registered)'}
            {totals.disbursementsMinor ? ` + disbursements ${money(totals.disbursementsMinor)}` : ''}
          </div>
          {totals.whtMinor ? (
            <div className="meta">
              They will deduct WHT of {money(totals.whtMinor)} and pay {money(totals.cashDueMinor)}; the rest comes as a WHT
              credit note.
            </div>
          ) : null}
        </div>
      ) : null}
      <button className="btn" disabled={action.busy}>
        Issue fee note
      </button>
    </form>
  );
}

function RecordPayment({ matterId, dossier, note, onDone }: { matterId: string; dossier: Dossier; note: FeeNoteView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const cashFirst = note.cashOutstandingMinor > 0;
  const [method, setMethod] = useState(cashFirst ? 'BANK_TRANSFER' : 'WHT_CREDIT_NOTE');
  const due = method === 'WHT_CREDIT_NOTE' ? note.whtOutstandingMinor : note.cashOutstandingMinor;
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(lagosToday);
  const [ref, setRef] = useState('');
  const [evidence, setEvidence] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ status: string; outstandingMinor: number }>(`matters/${matterId}/fee-notes/${note.id}/payments`, {
            body: {
              method,
              amountMinor: toMinor(amount || String(due / 100)),
              receivedOn: date,
              reference: ref,
              evidenceDocumentVersionId: evidence || undefined,
            },
          });
          setAmount('');
          setRef('');
          await onDone();
          return r.outstandingMinor
            ? `Recorded. ${formatMoney(r.outstandingMinor, note.currency)} still due on ${note.number}.`
            : `Recorded. ${note.number} is paid in full.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="How it was paid">
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            {(['BANK_TRANSFER', 'CHEQUE', 'CASH', 'POS', 'WHT_CREDIT_NOTE'] as const)
              .filter((m) => (m === 'WHT_CREDIT_NOTE' ? note.whtOutstandingMinor > 0 : note.cashOutstandingMinor > 0))
              .map((m) => (
                <option key={m} value={m}>
                  {PAYMENT_METHOD_LABELS[m]}
                </option>
              ))}
          </select>
        </Field>
        <Field label={`Amount (${note.currency})`} hint={`Up to ${formatMoney(due, note.currency)}`}>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={(due / 100).toFixed(2)} />
        </Field>
        <Field label="Date received">
          <input type="date" required min={note.issueDate} max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label={method === 'WHT_CREDIT_NOTE' ? 'Credit note number' : 'Bank or cheque reference'}>
          <input required minLength={2} maxLength={120} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
        <VersionSelect dossier={dossier} value={evidence} onChange={setEvidence} label="Evidence (optional)" />
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Record payment
      </button>
    </form>
  );
}

/** A client says they paid by transfer; the firm checks its statement, then confirms or rejects. */
function ConfirmNotice({
  matterId,
  note,
  notice,
  onDone,
}: {
  matterId: string;
  note: FeeNoteView;
  notice: PaymentNoticeView;
  onDone: () => Promise<void>;
}) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [amount, setAmount] = useState((Math.min(notice.amountMinor, note.cashOutstandingMinor) / 100).toFixed(2));
  const [date, setDate] = useState(notice.paidOn);
  const [ref, setRef] = useState(notice.bankReference ?? '');
  const [reason, setReason] = useState('');
  const base = `matters/${matterId}/fee-notes/${note.id}/payment-notices/${notice.id}`;
  return (
    <div className="card-warn" data-testid="payment-notice" style={{ padding: "0.75rem 1rem", margin: "0.75rem 0", borderRadius: 8 }}>
      <ActionStatus error={action.error} message={action.message} />
      <div className="title">
        {notice.submittedByName ?? 'The client'} says they paid {formatMoney(notice.amountMinor, note.currency)} on {day(notice.paidOn)}
      </div>
      <div className="meta">
        From {notice.payerName}
        {notice.bankReference ? ` · reference ${notice.bankReference}` : ''}
        {notice.hasProof ? ' · receipt sent (see Documents, waiting for review)' : ' · no receipt sent'}
      </div>
      <p className="hint">Check the firm&apos;s bank statement before confirming. Confirming records the payment on {note.number}.</p>
      <div className="form-grid">
        <Field label={`Amount received (${note.currency})`}>
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Date on the statement">
          <input type="date" min={note.issueDate} max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Statement reference">
          <input maxLength={120} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
      </div>
      <div className="money-row" style={{ justifyContent: 'flex-start' }}>
        <button
          type="button"
          className="btn btn-small"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              if (ref.trim().length < 2) throw new Error('Enter the reference from the bank statement.');
              await api(`${base}/confirm`, { body: { amountMinor: toMinor(amount), receivedOn: date, reference: ref } });
              await onDone();
              return `Payment confirmed and recorded on ${note.number}.`;
            })
          }
        >
          Confirm payment
        </button>
      </div>
      <Disclosure summary="Not on the statement?">
        <Field label="What to tell the client" hint="The client sees this">
          <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. We can't find this transfer on our statement" />
        </Field>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              if (reason.trim().length < 5) throw new Error('Tell the client why (at least 5 characters).');
              await api(`${base}/reject`, { body: { reason } });
              await onDone();
              return 'The client has been told the payment was not found.';
            })
          }
        >
          Tell the client it was not found
        </button>
      </Disclosure>
    </div>
  );
}

function NoteActions({ matterId, note, onDone }: { matterId: string; note: FeeNoteView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [reason, setReason] = useState('');
  const detail = useApiQuery<FeeNoteDoc>(`matters/${matterId}/fee-notes/${note.id}`);
  const reversible = (detail.data?.payments ?? []).filter(
    (p) => !p.isReversal && !p.reversed && p.method !== 'CLIENT_ACCOUNT' && p.method !== 'PAYSTACK',
  );
  const paid = note.paidCashMinor + note.whtCreditedMinor > 0;
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      {detail.data?.unappliedOnlineMinor ? (
        <Notice tone="warn">
          {formatMoney(detail.data.unappliedOnlineMinor, note.currency)} paid online came in after the note was settled.
          Refund it to the client.
        </Notice>
      ) : null}
      <Field label="Reason">
        <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. credit was for another client" />
      </Field>
      <div className="money-row" style={{ justifyContent: 'flex-start' }}>
        {reversible.map((p) => (
          <button
            key={p.id}
            type="button"
            className="btn btn-secondary btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                if (reason.trim().length < 5) throw new Error('Give a reason (at least 5 characters).');
                await api(`matters/${matterId}/fee-notes/${note.id}/payments/${p.id}/reverse`, { body: { reason } });
                await Promise.all([onDone(), detail.reload()]);
                return 'Payment reversed.';
              })
            }
          >
            Reverse {formatMoney(p.amountMinor, note.currency)} ({PAYMENT_METHOD_LABELS[p.method]})
          </button>
        ))}
        {!paid ? (
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                if (reason.trim().length < 5) throw new Error('Give a reason (at least 5 characters).');
                await api(`matters/${matterId}/fee-notes/${note.id}/cancel`, { body: { reason } });
                await onDone();
                return `${note.number} cancelled. Its entries can go on a new fee note.`;
              })
            }
          >
            Cancel this fee note
          </button>
        ) : null}
      </div>
    </>
  );
}

export function FeeNotesSection({
  matterId,
  dossier,
  query,
  onChange,
}: {
  matterId: string;
  dossier: Dossier;
  query: { data: MatterFeeNotes | null; error: string | null; loading: boolean; reload: () => Promise<void> };
  onChange: () => Promise<void>;
}) {
  const can = useCan();
  const { data, error, loading, reload } = query;
  const canManage = can('fee:manage');
  const refresh = async () => {
    await Promise.all([reload(), onChange()]);
  };
  return (
    <section className="card" aria-labelledby="fn-h">
      <h2 id="fn-h">Fee notes</h2>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          {canManage ? (
            <Disclosure summary="Prepare a fee note">
              <PrepareFeeNote key={data.unbilled.map((e) => e.id).join(',')} matterId={matterId} data={data} onDone={refresh} />
            </Disclosure>
          ) : null}
          {data.notes.length === 0 ? <Empty>No fee notes yet.</Empty> : null}
          <ul className="list">
            {data.notes.map((n) => (
              <li key={n.id} style={{ display: 'block' }}>
                <div className="money-row">
                  <div className="main">
                    <div className="title">
                      <Link href={`/workspace/fee-notes/${matterId}/${n.id}`}>{n.number}</Link> · {formatMoney(n.totalMinor, n.currency)}
                    </div>
                    <div className="meta">
                      {n.billToName} · issued {day(n.issueDate)} · due {day(n.dueDate)}
                      {n.status !== 'CANCELLED' && n.outstandingMinor ? ` · ${formatMoney(n.outstandingMinor, n.currency)} due` : ''}
                    </div>
                  </div>
                  {feeNoteBadge(n)}
                </div>
                {canManage
                  ? data.notices
                      .filter((x) => x.feeNoteId === n.id && x.status === 'PENDING')
                      .map((x) => <ConfirmNotice key={x.id} matterId={matterId} note={n} notice={x} onDone={refresh} />)
                  : null}
                {canManage && n.status !== 'PAID' && n.status !== 'CANCELLED' ? (
                  <>
                    <Disclosure summary={`Record a payment on ${n.number}`}>
                      <RecordPayment matterId={matterId} dossier={dossier} note={n} onDone={refresh} />
                    </Disclosure>
                    <Disclosure summary="Reverse a payment or cancel">
                      <NoteActions matterId={matterId} note={n} onDone={refresh} />
                    </Disclosure>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="hint">
            {data.settings.vatRegistered ? `VAT at ${data.settings.vatRateBp / 100}% is added to fees, not disbursements. ` : ''}
            Fee notes to companies show the WHT they deduct. Client money can settle a fee note from the Client money tab.{' '}
            <Link href="/workspace/fee-notes/settings">Fee note settings</Link>
          </p>
        </>
      ) : null}
    </section>
  );
}
