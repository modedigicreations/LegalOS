import { ConflictException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { feeNotePosition, type FeeNotePaymentMethod, type FeeNoteStatus } from '@legalos/contracts';

/**
 * The fee note payment ledger, shared by fee notes, client money (a transfer
 * to the office account that settles a fee note) and Paystack.
 */

export interface FeeNoteRow {
  id: string;
  tenant_id: string;
  matter_id: string;
  number: string;
  status: FeeNoteStatus;
  bill_to_name: string;
  bill_to_address: string | null;
  bill_to_email: string | null;
  bill_to_type: 'INDIVIDUAL' | 'COMPANY' | 'GOVERNMENT';
  issue_date: string;
  due_date: string;
  currency: string;
  fees_minor: string;
  disbursements_minor: string;
  vat_rate_bp: number;
  vat_minor: string;
  wht_rate_bp: number;
  wht_minor: string;
  total_minor: string;
  paid_cash_minor: string;
  wht_credited_minor: string;
  firm_name: string;
  firm_tin: string | null;
  payment_instructions: string | null;
  pay_to: Array<{ id: string; bankName: string; accountName: string; accountNumber: string; currency: string }>;
  notes: string | null;
  share_with_client: boolean;
  issued_by_user_id: string;
  created_at: Date;
  paid_at: Date | null;
  cancelled_reason: string | null;
  cancelled_at: Date | null;
}

export const FEE_NOTE_COLUMNS = `n.id, n.tenant_id, n.matter_id, n.number, n.status, n.bill_to_name, n.bill_to_address, n.bill_to_email,
  n.bill_to_type, to_char(n.issue_date, 'YYYY-MM-DD') AS issue_date, to_char(n.due_date, 'YYYY-MM-DD') AS due_date,
  n.currency, n.fees_minor, n.disbursements_minor, n.vat_rate_bp, n.vat_minor, n.wht_rate_bp, n.wht_minor, n.total_minor,
  n.paid_cash_minor, n.wht_credited_minor, n.firm_name, n.firm_tin, n.payment_instructions, n.pay_to, n.notes, n.share_with_client,
  n.issued_by_user_id, n.created_at, n.paid_at, n.cancelled_reason, n.cancelled_at`;

export function notePosition(n: FeeNoteRow) {
  return feeNotePosition(
    { totalMinor: Number(n.total_minor), whtMinor: Number(n.wht_minor) },
    Number(n.paid_cash_minor),
    Number(n.wht_credited_minor),
  );
}

export async function lockFeeNote(client: PoolClient, matterId: string, noteId: string): Promise<FeeNoteRow> {
  const res = await client.query<FeeNoteRow>(
    `SELECT ${FEE_NOTE_COLUMNS} FROM fee_notes n WHERE n.id = $1 AND n.matter_id = $2 FOR UPDATE`,
    [noteId, matterId],
  );
  if (!res.rows[0]) throw new NotFoundException('Fee note not found.');
  return res.rows[0];
}

/**
 * Records a payment (or the reversal of one) against a locked fee note and
 * moves the note, and its fee entries once fully paid, to the right status.
 */
export async function applyFeeNotePayment(
  client: PoolClient,
  note: FeeNoteRow,
  p: {
    method: FeeNotePaymentMethod;
    amountMinor: number;
    receivedOn: string;
    reference: string;
    recordedByUserId: string | null;
    evidenceDocumentVersionId?: string | null;
    clientMoneyEntryId?: string | null;
    paystackReference?: string | null;
    reversalOf?: { id: string; reason: string } | null;
  },
): Promise<{ paymentId: string; status: FeeNoteStatus; outstandingMinor: number }> {
  if (note.status === 'CANCELLED') throw new ConflictException('This fee note has been cancelled.');
  const isWht = p.method === 'WHT_CREDIT_NOTE';
  const sign = p.reversalOf ? -1 : 1;
  const pos = notePosition(note);
  if (!p.reversalOf) {
    if (note.status === 'PAID') throw new ConflictException('This fee note is already paid in full.');
    if (isWht && p.amountMinor > pos.whtOutstandingMinor) {
      throw new ConflictException(
        pos.whtOutstandingMinor === 0
          ? 'No withholding tax is expected on this fee note.'
          : `The WHT credit note can be for at most the WHT still expected.`,
      );
    }
    if (!isWht && p.amountMinor > pos.cashOutstandingMinor) {
      throw new ConflictException(
        `OVERPAYMENT: only ${pos.cashOutstandingMinor} is still due in cash on this fee note` +
          (pos.whtOutstandingMinor ? ' (the rest is the WHT the client deducts; record their credit note for that).' : '.'),
      );
    }
  }
  const ins = await client.query<{ id: string }>(
    `INSERT INTO fee_note_payments
       (tenant_id, matter_id, fee_note_id, method, amount_minor, received_on, reference, evidence_document_version_id,
        client_money_entry_id, paystack_reference, reversal_of_id, reason, recorded_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      note.tenant_id,
      note.matter_id,
      note.id,
      p.method,
      p.amountMinor,
      p.receivedOn,
      p.reference,
      p.evidenceDocumentVersionId ?? null,
      p.clientMoneyEntryId ?? null,
      p.paystackReference ?? null,
      p.reversalOf?.id ?? null,
      p.reversalOf?.reason ?? null,
      p.recordedByUserId,
    ],
  );
  const paidCash = Number(note.paid_cash_minor) + (isWht ? 0 : sign * p.amountMinor);
  const whtCredited = Number(note.wht_credited_minor) + (isWht ? sign * p.amountMinor : 0);
  const next = feeNotePosition({ totalMinor: Number(note.total_minor), whtMinor: Number(note.wht_minor) }, paidCash, whtCredited);
  await client.query(
    `UPDATE fee_notes SET paid_cash_minor = $1, wht_credited_minor = $2, status = $3,
            paid_at = CASE WHEN $3 = 'PAID' THEN now() ELSE NULL END
      WHERE id = $4`,
    [paidCash, whtCredited, next.status, note.id],
  );
  if (next.status === 'PAID') {
    await client.query(
      `UPDATE fee_entries SET status = 'PAID', status_note = $1, status_changed_by_user_id = $2, status_changed_at = now()
        WHERE status = 'INVOICED' AND id IN (SELECT fee_entry_id FROM fee_note_lines WHERE fee_note_id = $3 AND active)`,
      [`Paid: fee note ${note.number}`, p.recordedByUserId, note.id],
    );
  }
  note.paid_cash_minor = String(paidCash);
  note.wht_credited_minor = String(whtCredited);
  note.status = next.status;
  return { paymentId: ins.rows[0]!.id, status: next.status, outstandingMinor: next.outstandingMinor };
}

/** True when a fee entry sits on a live (not cancelled) fee note. */
export async function feeEntryOnLiveNote(client: PoolClient, feeEntryId: string): Promise<string | null> {
  const res = await client.query<{ number: string }>(
    `SELECT n.number FROM fee_note_lines l JOIN fee_notes n ON n.id = l.fee_note_id
      WHERE l.fee_entry_id = $1 AND l.active`,
    [feeEntryId],
  );
  return res.rows[0]?.number ?? null;
}
