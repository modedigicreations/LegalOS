'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CLIENT_MONEY_TYPE_LABELS, type ClientMoneyEntryType } from '@legalos/contracts';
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
  formatMoney,
  toMinor,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { VersionSelect, type Dossier, type TabProps } from './common';

export interface ClientAccountView {
  id: string;
  name: string;
  bankName: string;
  last4: string;
  currency: string;
  isActive: boolean;
}

export interface MoneyEntryView {
  id: string;
  bankAccountId: string;
  entryType: ClientMoneyEntryType;
  direction: 'IN' | 'OUT';
  amountMinor: number;
  currency: string;
  entryDate: string;
  counterparty: string;
  bankReference: string | null;
  purpose: string;
  feeEntryId: string | null;
  status: 'PENDING_APPROVAL' | 'POSTED' | 'REJECTED';
  reversalOfId: string | null;
  decisionNote: string | null;
  requestedByName?: string;
  decidedByName?: string | null;
  reversedById?: string | null;
  mine: boolean;
}

interface MatterMoney {
  accounts: ClientAccountView[];
  positions: Array<{ bankAccountId: string; currency: string; posted: number; pendingOut: number; available: number }>;
  entries: MoneyEntryView[];
  invoicedFees: Array<{ id: string; description: string; amountMinor: number; currency: string; invoiceReference: string | null }>;
  openFeeNotes?: Array<{ id: string; number: string; currency: string; dueMinor: number }>;
}

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

export const accountLabel = (a: ClientAccountView) => `${a.name} (${a.bankName} ••${a.last4})`;

const PAYOUT_LABELS = {
  PAYMENT: 'Pay a third party',
  TRANSFER_TO_OFFICE: 'Transfer billed fees to the office account',
  REFUND: 'Refund the client',
} as const;

function AccountSelect({ accounts, value, onChange }: { accounts: ClientAccountView[]; value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Client bank account">
      <select required value={value} onChange={(e) => onChange(e.target.value)}>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {accountLabel(a)}
          </option>
        ))}
      </select>
    </Field>
  );
}

function RecordReceipt({ matterId, dossier, accounts, onDone }: { matterId: string; dossier: Dossier; accounts: ClientAccountView[]; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [chosenAccountId, setAccountId] = useState('');
  const accountId = accounts.some((a) => a.id === chosenAccountId) ? chosenAccountId : (accounts[0]?.id ?? '');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(lagosToday);
  const [from, setFrom] = useState('');
  const [ref, setRef] = useState('');
  const [purpose, setPurpose] = useState('');
  const [evidence, setEvidence] = useState('');
  const [tell, setTell] = useState(true);
  const [receivedAs, setReceivedAs] = useState('TRANSFER');
  const [cashNote, setCashNote] = useState('');
  const currency = accounts.find((a) => a.id === accountId)?.currency ?? 'NGN';
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ balanceMinor: number }>(`matters/${matterId}/client-money/receipts`, {
            body: {
              bankAccountId: accountId,
              amountMinor: toMinor(amount),
              entryDate: date,
              counterparty: from,
              bankReference: ref || undefined,
              purpose,
              evidenceDocumentVersionId: evidence || undefined,
              tellClient: tell,
              receivedAs,
              cashNote: receivedAs === 'CASH' && cashNote ? cashNote : undefined,
            },
          });
          setAmount('');
          setCashNote('');
          setRef('');
          setPurpose('');
          await onDone();
          return `Recorded. This client now has ${formatMoney(r.balanceMinor, currency)} in that account.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <AccountSelect accounts={accounts} value={accountId} onChange={setAccountId} />
        <Field label={`Amount (${currency})`}>
          <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="5,000,000" />
        </Field>
        <Field label="Date it reached the account">
          <input type="date" required max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Received from">
          <input required minLength={2} maxLength={200} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="Received as">
          <select value={receivedAs} onChange={(e) => setReceivedAs(e.target.value)}>
            <option value="TRANSFER">Bank transfer</option>
            <option value="CASH">Cash</option>
            <option value="CHEQUE">Cheque</option>
            <option value="OTHER">Other</option>
          </select>
        </Field>
        {receivedAs === 'CASH' ? (
          <Field
            label="Why it was accepted in cash"
            hint="Needed when cash from this payer in the last 7 days is over ₦5m, or not in naira (MLPPA 2022 s.2)"
            className="span-2"
          >
            <input minLength={10} maxLength={500} value={cashNote} onChange={(e) => setCashNote(e.target.value)} />
          </Field>
        ) : null}
        <Field label="Bank reference (optional)">
          <input maxLength={120} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
        <Field label="What it is for" className="span-2">
          <input required minLength={3} maxLength={500} value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="Deposit towards the purchase price" />
        </Field>
        <VersionSelect dossier={dossier} value={evidence} onChange={setEvidence} label="Evidence (optional)" hint="e.g. the credit alert or teller" />
      </div>
      <Check label="Also post a note on the client's timeline (their money statement always shows every posted movement)" checked={tell} onChange={setTell} />
      <button className="btn" disabled={action.busy}>
        Record money received
      </button>
    </form>
  );
}

function RequestPayout({
  matterId,
  dossier,
  data,
  onDone,
}: {
  matterId: string;
  dossier: Dossier;
  data: MatterMoney;
  onDone: () => Promise<void>;
}) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const funded = data.accounts.filter((a) => (data.positions.find((p) => p.bankAccountId === a.id)?.available ?? 0) > 0);
  const [type, setType] = useState<keyof typeof PAYOUT_LABELS>('PAYMENT');
  const [chosenAccountId, setAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(lagosToday);
  const [to, setTo] = useState('');
  const [purpose, setPurpose] = useState('');
  const [feeId, setFeeId] = useState('');
  const [evidence, setEvidence] = useState('');
  if (!funded.length) return <Empty>There is no money available to pay out on this matter.</Empty>;
  // The list of funded accounts changes as money comes in; never hold on to a stale choice.
  const accountId = funded.some((a) => a.id === chosenAccountId) ? chosenAccountId : funded[0]!.id;
  const pos = data.positions.find((p) => p.bankAccountId === accountId);
  const currency = pos?.currency ?? 'NGN';
  const fees = data.invoicedFees.filter((f) => f.currency === currency);
  const notes = (data.openFeeNotes ?? []).filter((n) => n.currency === currency && n.dueMinor > 0);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/client-money/payouts`, {
            body: {
              entryType: type,
              bankAccountId: accountId,
              amountMinor: toMinor(amount),
              entryDate: date,
              counterparty: to,
              purpose,
              feeEntryId: type === 'TRANSFER_TO_OFFICE' && feeId && !feeId.startsWith('note:') ? feeId : undefined,
              feeNoteId: type === 'TRANSFER_TO_OFFICE' && feeId.startsWith('note:') ? feeId.slice(5) : undefined,
              evidenceDocumentVersionId: evidence || undefined,
            },
          });
          setAmount('');
          setPurpose('');
          setFeeId('');
          await onDone();
          return 'Sent for approval. Someone else with approval rights must approve it before the money moves.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="What is happening">
          <select
            value={type}
            onChange={(e) => {
              const t = e.target.value as keyof typeof PAYOUT_LABELS;
              setType(t);
              if (t === 'REFUND' && !to) setTo(dossier.parties.find((p) => p.party_role === 'CLIENT')?.full_name ?? '');
            }}
          >
            {Object.entries(PAYOUT_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <AccountSelect accounts={funded} value={accountId} onChange={setAccountId} />
        {type === 'TRANSFER_TO_OFFICE' ? (
          <Field label="Billed fee it pays" hint="Only fees already billed to the client, on a fee note or otherwise, can be taken">
            <select
              value={feeId}
              onChange={(e) => {
                setFeeId(e.target.value);
                const fn = notes.find((x) => `note:${x.id}` === e.target.value);
                if (fn) {
                  setAmount((fn.dueMinor / 100).toFixed(2));
                  setPurpose(`Payment of fee note ${fn.number}`);
                  if (!to) setTo('Office account');
                }
                const f = fees.find((x) => x.id === e.target.value);
                if (f) {
                  setAmount((f.amountMinor / 100).toFixed(2));
                  setPurpose(`Fees per ${f.invoiceReference ?? 'fee note'}: ${f.description}`.slice(0, 500));
                  if (!to) setTo('Office account');
                }
              }}
            >
              <option value="">Not linked to a fee entry</option>
              {notes.map((n) => (
                <option key={n.id} value={`note:${n.id}`}>
                  Fee note {n.number} · {formatMoney(n.dueMinor, n.currency)} due
                </option>
              ))}
              {fees.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.invoiceReference ?? 'Billed'} · {f.description} · {formatMoney(f.amountMinor, f.currency)}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label={`Amount (${currency})`} hint={pos ? `Available: ${formatMoney(pos.available, currency)}` : undefined}>
          <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Payment date">
          <input type="date" required max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Paid to">
          <input required minLength={2} maxLength={200} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <Field label="What it is for" className="span-2">
          <input required minLength={3} maxLength={500} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
        </Field>
        <VersionSelect dossier={dossier} value={evidence} onChange={setEvidence} label="Authority (optional)" hint="e.g. the client's written instruction" />
      </div>
      <button className="btn" disabled={action.busy}>
        Ask for approval
      </button>
    </form>
  );
}

/** Approve or reject a pending payout. Used on the matter and the firm page. */
export function DecidePayout({ matterId, entry, onDone }: { matterId: string; entry: MoneyEntryView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [ref, setRef] = useState(entry.bankReference ?? '');
  const [note, setNote] = useState('');
  const [tell, setTell] = useState(true);
  if (entry.mine) return <p className="meta">Waiting for someone else to approve your request.</p>;
  const amount = formatMoney(entry.amountMinor, entry.currency);
  return (
    <form onSubmit={(e) => e.preventDefault()}>
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Bank reference once paid (optional)">
          <input maxLength={120} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
        <Field label="Note" hint="Needed to reject">
          <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <Check label="Also post a note on the client's timeline (their money statement always shows every posted movement)" checked={tell} onChange={setTell} />
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn"
          disabled={action.busy}
          aria-label={`Approve ${amount} to ${entry.counterparty}`}
          onClick={() =>
            void action.run(async () => {
              await api(`matters/${matterId}/client-money/entries/${entry.id}/approve`, {
                body: { bankReference: ref || undefined, note: note || undefined, tellClient: tell },
              });
              await onDone();
              return `Approved: ${amount} to ${entry.counterparty}.`;
            })
          }
        >
          Approve
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              if (note.trim().length < 5) throw new Error('Say why you are rejecting it (at least 5 characters).');
              await api(`matters/${matterId}/client-money/entries/${entry.id}/reject`, { body: { note } });
              await onDone();
              return 'Rejected. The money stays in the client account.';
            })
          }
        >
          Reject
        </button>
      </div>
    </form>
  );
}

function Reverse({ matterId, entry, onDone }: { matterId: string; entry: MoneyEntryView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(lagosToday);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/client-money/entries/${entry.id}/reverse`, { body: { reason, entryDate: date } });
          await onDone();
          return 'Reversed.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Why">
          <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Cheque returned unpaid" />
        </Field>
        <Field label="Date">
          <input type="date" required min={entry.entryDate} max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
      <button className="btn btn-secondary btn-small" disabled={action.busy}>
        Reverse this entry
      </button>
    </form>
  );
}

export function EntryLine({ entry }: { entry: MoneyEntryView }) {
  const sign = entry.direction === 'IN' ? '+' : '−';
  return (
    <>
      <div className="main">
        <div className="title">
          <span className={entry.direction === 'IN' ? 'money-in' : 'money-out'}>
            {sign}
            {formatMoney(entry.amountMinor, entry.currency)}
          </span>{' '}
          · {CLIENT_MONEY_TYPE_LABELS[entry.entryType]}
          {entry.direction === 'IN' && entry.entryType !== 'REVERSAL' ? ' from ' : entry.entryType === 'REVERSAL' ? '' : ' to '}
          {entry.entryType === 'REVERSAL' ? '' : entry.counterparty}
        </div>
        <div className="meta">
          {formatDate(entry.entryDate)} · {entry.purpose}
          {entry.bankReference ? ` · Ref ${entry.bankReference}` : ''}
        </div>
        {entry.requestedByName ? (
          <div className="meta">
            By {entry.requestedByName}
            {entry.decidedByName ? ` · ${entry.status === 'REJECTED' ? 'rejected' : 'approved'} by ${entry.decidedByName}` : ''}
            {entry.decisionNote ? ` · “${entry.decisionNote}”` : ''}
          </div>
        ) : null}
      </div>
      <span className={`badge ${entry.status === 'PENDING_APPROVAL' ? 'badge-warn' : ''}`}>
        {entry.status === 'PENDING_APPROVAL' ? 'Awaiting approval' : entry.status === 'REJECTED' ? 'Rejected' : entry.reversedById ? 'Reversed' : 'Posted'}
      </span>
    </>
  );
}

export function ClientMoneyTab({ matterId, dossier }: TabProps) {
  const can = useCan();
  const { data, error, loading, reload } = useApiQuery<MatterMoney>(`matters/${matterId}/client-money`);
  if (error && !data) return <Notice tone="error">{error}</Notice>;
  if (loading && !data) return <Loading />;
  if (!data) return null;
  const active = data.accounts.filter((a) => a.isActive);
  const canRecord = can('client_money:record');
  const canApprove = can('client_money:approve');
  const pending = data.entries.filter((e) => e.status === 'PENDING_APPROVAL');
  const history = data.entries.filter((e) => e.status !== 'PENDING_APPROVAL');

  return (
    <>
      <section className="card" aria-labelledby="cm-held-h">
        <h2 id="cm-held-h">Money held for this client</h2>
        {data.positions.length === 0 ? <Empty>No client money on this matter yet.</Empty> : null}
        <div className="stats stats-money">
          {data.positions.map((p) => {
            const a = data.accounts.find((x) => x.id === p.bankAccountId);
            return (
              <div key={p.bankAccountId} className="stat" data-testid="cm-balance">
                <span className="value">{formatMoney(p.posted, p.currency)}</span>
                <span className="label">{a ? accountLabel(a) : 'Client account'}</span>
                {p.pendingOut ? (
                  <div className="meta">
                    {formatMoney(p.pendingOut, p.currency)} waiting for approval · {formatMoney(p.available, p.currency)} available
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        <p className="hint">
          Money out needs a second person to approve it, and can never be more than this client has in that account.
          Mistakes are reversed, not edited.
        </p>
        {active.length === 0 ? (
          <Notice tone="warn">
            The firm has no client bank account set up yet. <Link href="/workspace/client-money">Set one up</Link>.
          </Notice>
        ) : canRecord ? (
          <>
            <Disclosure summary="Record money received">
              <RecordReceipt matterId={matterId} dossier={dossier} accounts={active} onDone={reload} />
            </Disclosure>
            <Disclosure summary="Pay money out">
              <RequestPayout matterId={matterId} dossier={dossier} data={{ ...data, accounts: active }} onDone={reload} />
            </Disclosure>
          </>
        ) : null}
      </section>

      {pending.length ? (
        <section className="card card-warn" aria-labelledby="cm-pending-h">
          <h2 id="cm-pending-h">Waiting for approval</h2>
          <ul className="list">
            {pending.map((e) => (
              <li key={e.id} style={{ display: 'block' }}>
                <div className="money-row">
                  <EntryLine entry={e} />
                </div>
                {canApprove ? <DecidePayout matterId={matterId} entry={e} onDone={reload} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="card" aria-labelledby="cm-ledger-h">
        <h2 id="cm-ledger-h">Ledger</h2>
        {history.length === 0 ? <Empty>Nothing yet.</Empty> : null}
        <ul className="list">
          {history.map((e) => (
            <li key={e.id} style={{ display: 'block' }}>
              <div className="money-row">
                <EntryLine entry={e} />
              </div>
              {canApprove && e.status === 'POSTED' && e.entryType !== 'REVERSAL' && !e.reversedById && !e.feeEntryId ? (
                <Disclosure summary="Reverse">
                  <Reverse matterId={matterId} entry={e} onDone={reload} />
                </Disclosure>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
