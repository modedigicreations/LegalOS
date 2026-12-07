'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { PAYMENT_NOTICE_STATUS_LABELS } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import {
  ActionStatus,
  Disclosure,
  Field,
  Notice,
  fileToBase64,
  formatMoney,
  guessMimeType,
  toMinor,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { HowToPay, day, feeNoteBadge, type FeeNoteView, type PaymentNoticeView } from './FeeNoteDocument';

interface PortalNotes {
  onlinePayment: boolean;
  notes: FeeNoteView[];
  notices: PaymentNoticeView[];
}

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

/** "I have paid": the client tells the firm about a transfer. Nothing is recorded until the firm confirms it. */
function TellUsYouPaid({
  matterId,
  note,
  canUpload,
  onDone,
}: {
  matterId: string;
  note: FeeNoteView;
  canUpload: boolean;
  onDone: () => Promise<void>;
}) {
  const { api, profile } = useSession();
  const action = useAction({ persist: true });
  const [amount, setAmount] = useState((note.cashOutstandingMinor / 100).toFixed(2));
  const [date, setDate] = useState(lagosToday);
  const [payer, setPayer] = useState(note.billToName || profile?.user?.fullName || '');
  const [ref, setRef] = useState('');
  const [file, setFile] = useState<File | null>(null);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          let intakeDropId: string | undefined;
          if (file) {
            const drop = await api<{ intakeId: string }>(`portal/matters/${matterId}/intake-drops`, {
              body: {
                title: `Proof of payment for ${note.number}`,
                fileName: file.name,
                mimeType: guessMimeType(file),
                purpose: 'PAYMENT_RECEIPT',
                contentBase64: await fileToBase64(file),
              },
            });
            intakeDropId = drop.intakeId;
          }
          await api(`portal/matters/${matterId}/fee-notes/${note.id}/payment-notices`, {
            body: { amountMinor: toMinor(amount), paidOn: date, payerName: payer, bankReference: ref || undefined, intakeDropId },
          });
          setFile(null);
          setRef('');
          await onDone();
          return 'Thank you. The firm will check its bank statement and confirm your payment.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label={`Amount you sent (${note.currency})`}>
          <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Date you paid">
          <input type="date" required min={note.issueDate} max={lagosToday()} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Name on the paying account">
          <input required minLength={2} maxLength={200} value={payer} onChange={(e) => setPayer(e.target.value)} />
        </Field>
        <Field label="Transfer reference (optional)" hint="From your bank's receipt or alert">
          <input maxLength={120} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
        {canUpload ? (
          <Field label="Receipt (optional)" hint="Screenshot or PDF of the transfer receipt">
            <input type="file" accept="application/pdf,image/png,image/jpeg" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
        ) : null}
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Send to the firm
      </button>
    </form>
  );
}

/** The client's fee notes on one matter: where to pay by transfer, and card payment when the firm has Paystack. */
export function PortalFeeNotes({ matterId, canUpload = false }: { matterId: string; canUpload?: boolean }) {
  const { api } = useSession();
  const { data, reload } = useApiQuery<PortalNotes>(`portal/matters/${matterId}/fee-notes`);
  const pay = useAction({ persist: true });
  const checked = useRef(false);

  // Coming back from Paystack: confirm the payment straight away rather than wait for the webhook.
  useEffect(() => {
    if (checked.current || typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search);
    const reference = q.get('reference') ?? q.get('trxref');
    if (q.get('paystack') !== '1' || !reference) return;
    checked.current = true;
    window.history.replaceState(null, '', window.location.pathname);
    void pay.run(async () => {
      const r = await api<{ status: string }>(`portal/matters/${matterId}/paystack/verify`, { body: { reference } });
      await reload();
      if (r.status === 'SUCCESS') return 'Thank you. Your payment has been received and recorded.';
      if (r.status === 'FAILED') throw new Error('The payment did not go through. You have not been charged.');
      return 'Your payment is still being confirmed. This page will show it once Paystack confirms it.';
    });
  }, [api, matterId, pay, reload]);

  if (!data?.notes.length) return null;
  return (
    <section className="card" aria-labelledby="fee-notes-h">
      <h2 id="fee-notes-h">Fee notes</h2>
      <ActionStatus error={pay.error} message={pay.message} />
      <ul className="list" data-testid="portal-fee-notes">
        {data.notes.map((n) => {
          const open = n.status !== 'PAID' && n.status !== 'CANCELLED' && n.cashOutstandingMinor > 0;
          const mine = data.notices.filter((x) => x.feeNoteId === n.id);
          return (
            <li key={n.id} style={{ display: 'block' }}>
              <div className="money-row">
                <div className="main">
                  <div className="title">
                    <Link href={`/portal/matters/${matterId}/fee-notes/${n.id}`}>{n.number}</Link> · {formatMoney(n.totalMinor, n.currency)}
                  </div>
                  <div className="meta">
                    Issued {day(n.issueDate)} · due {day(n.dueDate)}
                    {open ? ` · to pay ${formatMoney(n.cashOutstandingMinor, n.currency)}` : ''}
                  </div>
                </div>
                {feeNoteBadge(n)}
              </div>
              {mine.length ? (
                <ul className="notice-list">
                  {mine.map((x) => (
                    <li key={x.id}>
                      You told us you paid {formatMoney(x.amountMinor, n.currency)} on {day(x.paidOn)}:{' '}
                      <span className={`badge ${x.status === 'CONFIRMED' ? 'badge-ok' : x.status === 'REJECTED' ? 'badge-danger' : 'badge-warn'}`}>
                        {PAYMENT_NOTICE_STATUS_LABELS[x.status]}
                      </span>
                      {x.decisionNote ? <div className="meta">{x.decisionNote}</div> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {open ? (
                <>
                  <HowToPay note={n} copy />
                  {n.payTo.length ? (
                    <Notice tone="warn">
                      Pay only into the account shown here. The firm will never change its bank details by email, phone or
                      WhatsApp. If anyone asks you to pay elsewhere, call your lawyer first.
                    </Notice>
                  ) : null}
                  <Disclosure summary={`I have paid ${n.number}`}>
                    <TellUsYouPaid matterId={matterId} note={n} canUpload={canUpload} onDone={reload} />
                  </Disclosure>
                  {data.onlinePayment ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      disabled={pay.busy}
                      onClick={() =>
                        void pay.run(async () => {
                          const r = await api<{ authorizationUrl: string }>(`portal/matters/${matterId}/fee-notes/${n.id}/pay`, {
                            body: {},
                          });
                          window.location.assign(r.authorizationUrl);
                          return 'Taking you to Paystack…';
                        })
                      }
                    >
                      Pay by card instead
                    </button>
                  ) : null}
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
