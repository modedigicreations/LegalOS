'use client';

import { FEE_NOTE_STATUS_LABELS, PAYMENT_METHOD_LABELS, type FeeNotePaymentMethod, type FeeNoteStatus } from '@legalos/contracts';
import { formatMoney } from '@/components/ui';

export interface FeeNoteView {
  id: string;
  matterId: string;
  number: string;
  status: FeeNoteStatus;
  billToName: string;
  billToAddress: string | null;
  billToEmail: string | null;
  billToType: 'INDIVIDUAL' | 'COMPANY' | 'GOVERNMENT';
  issueDate: string;
  dueDate: string;
  currency: string;
  feesMinor: number;
  disbursementsMinor: number;
  vatRateBp: number;
  vatMinor: number;
  whtRateBp: number;
  whtMinor: number;
  totalMinor: number;
  paidCashMinor: number;
  whtCreditedMinor: number;
  outstandingMinor: number;
  cashOutstandingMinor: number;
  whtOutstandingMinor: number;
  daysOverdue: number;
  firmName: string;
  firmTin: string | null;
  paymentInstructions: string | null;
  payTo: PayToAccount[];
  notes: string | null;
  cancelledReason: string | null;
}

export interface PayToAccount {
  id: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  currency: string;
}

export interface PaymentNoticeView {
  id: string;
  matterId: string;
  feeNoteId: string;
  amountMinor: number;
  paidOn: string;
  payerName: string;
  bankReference: string | null;
  hasProof: boolean;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED';
  decisionNote: string | null;
  createdAt: string;
  submittedByName?: string;
}

/** The firm's bank account(s) as printed on the fee note, with the reference to quote. */
export function HowToPay({ note, copy = false }: { note: FeeNoteView; copy?: boolean }) {
  if (!note.payTo.length && !note.paymentInstructions) return null;
  return (
    <section className="fee-note-pay" data-testid="how-to-pay">
      <div className="meta">How to pay</div>
      {note.payTo.map((a) => (
        <div key={a.id} className="pay-to">
          <div>
            <strong>{a.bankName}</strong>
          </div>
          <div>{a.accountName}</div>
          <div className="pay-to-number">
            <span className="mono">{a.accountNumber}</span>
            {copy ? (
              <button
                type="button"
                className="btn btn-secondary btn-small no-print"
                onClick={() => void navigator.clipboard?.writeText(a.accountNumber).catch(() => {})}
                aria-label={`Copy account number ${a.accountNumber}`}
              >
                Copy
              </button>
            ) : null}
          </div>
        </div>
      ))}
      {note.paymentInstructions ? <div style={{ whiteSpace: 'pre-line' }}>{note.paymentInstructions}</div> : null}
      <div>
        Quote <strong>{note.number}</strong> as the transfer narration.
      </div>
    </section>
  );
}

export interface FeeNoteDoc {
  note: FeeNoteView;
  matter: { id: string; referenceCode: string; title: string };
  lines: Array<{ id: string; kind: 'FEE' | 'DISBURSEMENT'; description: string; workDate: string; amountMinor: number }>;
  payments: Array<{
    id: string;
    method: FeeNotePaymentMethod;
    amountMinor: number;
    receivedOn: string;
    reference?: string;
    isReversal: boolean;
    reversed: boolean;
    reason?: string | null;
  }>;
  unappliedOnlineMinor: number;
}

export const day = (d: string) =>
  new Date(`${d}T12:00:00+01:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Lagos' });
const pct = (bp: number) => `${bp % 100 ? (bp / 100).toFixed(2).replace(/0$/, '') : String(bp / 100)}%`;

export function feeNoteBadge(n: Pick<FeeNoteView, 'status' | 'daysOverdue'>) {
  const tone = n.status === 'PAID' ? 'badge-ok' : n.status === 'CANCELLED' ? '' : n.daysOverdue > 0 ? 'badge-danger' : 'badge-warn';
  const label = n.daysOverdue > 0 && n.status !== 'PAID' ? `Overdue ${n.daysOverdue}d` : FEE_NOTE_STATUS_LABELS[n.status];
  return <span className={`badge ${tone}`}>{label}</span>;
}

/** The fee note as the client receives it. Prints cleanly on A4. */
export function FeeNoteDocument({ doc }: { doc: FeeNoteDoc }) {
  const n = doc.note;
  const money = (v: number) => formatMoney(v, n.currency);
  const fees = doc.lines.filter((l) => l.kind === 'FEE');
  const disb = doc.lines.filter((l) => l.kind === 'DISBURSEMENT');
  return (
    <article className="fee-note" aria-label={`Fee note ${n.number}`}>
      <header className="fee-note-head">
        <div>
          <div className="fee-note-firm">{n.firmName}</div>
          {n.firmTin ? <div className="meta">TIN {n.firmTin}</div> : null}
        </div>
        <div className="fee-note-id">
          <div className="fee-note-title">Fee note</div>
          <div>
            <strong>{n.number}</strong>
          </div>
          <div className="meta">Issued {day(n.issueDate)}</div>
          <div className="meta">Due {day(n.dueDate)}</div>
        </div>
      </header>
      {n.status === 'CANCELLED' ? <p className="error-text">Cancelled: {n.cancelledReason}</p> : null}
      <section className="fee-note-to">
        <div className="meta">To</div>
        <div>
          <strong>{n.billToName}</strong>
        </div>
        {n.billToAddress ? <div style={{ whiteSpace: 'pre-line' }}>{n.billToAddress}</div> : null}
        <div className="meta">
          Re: {doc.matter.title} ({doc.matter.referenceCode})
        </div>
      </section>

      <table className="fee-note-table">
        <thead>
          <tr>
            <th scope="col">Description</th>
            <th scope="col" className="num">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {fees.length ? (
            <tr className="group">
              <th scope="rowgroup" colSpan={2}>
                Professional fees
              </th>
            </tr>
          ) : null}
          {fees.map((l) => (
            <tr key={l.id}>
              <td>
                {l.description}
                <div className="meta">{day(l.workDate)}</div>
              </td>
              <td className="num">{money(l.amountMinor)}</td>
            </tr>
          ))}
          {disb.length ? (
            <tr className="group">
              <th scope="rowgroup" colSpan={2}>
                Disbursements (at cost)
              </th>
            </tr>
          ) : null}
          {disb.map((l) => (
            <tr key={l.id}>
              <td>
                {l.description}
                <div className="meta">{day(l.workDate)}</div>
              </td>
              <td className="num">{money(l.amountMinor)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Professional fees</td>
            <td className="num">{money(n.feesMinor)}</td>
          </tr>
          {n.vatMinor || n.vatRateBp ? (
            <tr>
              <td>VAT at {pct(n.vatRateBp)} on fees</td>
              <td className="num">{money(n.vatMinor)}</td>
            </tr>
          ) : null}
          {n.disbursementsMinor ? (
            <tr>
              <td>Disbursements</td>
              <td className="num">{money(n.disbursementsMinor)}</td>
            </tr>
          ) : null}
          <tr className="total">
            <td>Total</td>
            <td className="num" data-testid="fee-note-total">
              {money(n.totalMinor)}
            </td>
          </tr>
          {n.whtMinor ? (
            <tr>
              <td>
                Less WHT at {pct(n.whtRateBp)} on fees, if you deduct it
                <div className="meta">Please send us the WHT credit note.</div>
              </td>
              <td className="num">({money(n.whtMinor)})</td>
            </tr>
          ) : null}
          {n.whtMinor ? (
            <tr className="total">
              <td>Amount to pay</td>
              <td className="num">{money(n.totalMinor - n.whtMinor)}</td>
            </tr>
          ) : null}
        </tfoot>
      </table>

      {doc.payments.length ? (
        <section>
          <h3>Payments received</h3>
          <ul className="list">
            {doc.payments.map((p) => (
              <li key={p.id}>
                <div className="main">
                  <div className="title">
                    {money(p.amountMinor)} · {p.isReversal ? 'Reversal' : PAYMENT_METHOD_LABELS[p.method]}
                    {p.reversed ? ' (reversed)' : ''}
                  </div>
                  <div className="meta">
                    {day(p.receivedOn)}
                    {p.reference ? ` · ${p.reference}` : ''}
                    {p.reason ? ` · ${p.reason}` : ''}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          <p>
            <strong>Still due: {money(n.outstandingMinor)}</strong>
            {n.whtOutstandingMinor ? ` (of which ${money(n.whtOutstandingMinor)} is the WHT credit note)` : ''}
          </p>
        </section>
      ) : null}

      {n.status !== 'PAID' && n.status !== 'CANCELLED' ? <HowToPay note={n} /> : null}
      {n.notes ? <p style={{ whiteSpace: 'pre-line' }}>{n.notes}</p> : null}
    </article>
  );
}
