import { z } from 'zod';
import { IsoDateSchema } from './court.js';

// ============================================================================
// FEE NOTES
//
// A fee note bills a client for unbilled fee entries on a matter. VAT is
// charged on professional fees (not on disbursements recovered at cost) when
// the firm is VAT-registered. A company or government client deducts
// withholding tax (WHT) from the fees and later sends a credit note; until
// the credit note arrives, that part of the bill stays open as "awaiting WHT
// credit". Payments come by bank transfer, from client money (through the
// two-person approval), or by Paystack from the client portal.
// ============================================================================

/** Nigeria's VAT rate since 1 February 2020 (Finance Act 2019), in basis points. */
export const NIGERIA_VAT_RATE_BP = 750;

export const BillToTypeSchema = z.enum(['INDIVIDUAL', 'COMPANY', 'GOVERNMENT']);
export type BillToType = z.infer<typeof BillToTypeSchema>;
export const BILL_TO_LABELS: Record<BillToType, string> = {
  INDIVIDUAL: 'An individual',
  COMPANY: 'A company or business',
  GOVERNMENT: 'A government body',
};

export const FeeNoteStatusSchema = z.enum(['ISSUED', 'PART_PAID', 'AWAITING_WHT_CREDIT', 'PAID', 'CANCELLED']);
export type FeeNoteStatus = z.infer<typeof FeeNoteStatusSchema>;
export const FEE_NOTE_STATUS_LABELS: Record<FeeNoteStatus, string> = {
  ISSUED: 'Unpaid',
  PART_PAID: 'Part paid',
  AWAITING_WHT_CREDIT: 'Awaiting WHT credit note',
  PAID: 'Paid',
  CANCELLED: 'Cancelled',
};

export const FeeNotePaymentMethodSchema = z.enum([
  'BANK_TRANSFER',
  'CHEQUE',
  'CASH',
  'POS',
  'WHT_CREDIT_NOTE',
  'CLIENT_ACCOUNT',
  'PAYSTACK',
]);
export type FeeNotePaymentMethod = z.infer<typeof FeeNotePaymentMethodSchema>;
export const PAYMENT_METHOD_LABELS: Record<FeeNotePaymentMethod, string> = {
  BANK_TRANSFER: 'Bank transfer',
  CHEQUE: 'Cheque',
  CASH: 'Cash',
  POS: 'Card (POS)',
  WHT_CREDIT_NOTE: 'WHT credit note',
  CLIENT_ACCOUNT: 'From client account',
  PAYSTACK: 'Paid online (Paystack)',
};
/** Methods a person records by hand; the others come from other ledgers. */
export const ManualPaymentMethodSchema = z.enum(['BANK_TRANSFER', 'CHEQUE', 'CASH', 'POS', 'WHT_CREDIT_NOTE']);

const AmountSchema = z.number().int().positive().max(1_000_000_000_000_000);
const RateBpSchema = z.number().int().min(0).max(5000);

export interface FeeNoteLineInput {
  kind: 'FEE' | 'DISBURSEMENT';
  amountMinor: number;
}

export interface FeeNoteTotals {
  feesMinor: number;
  disbursementsMinor: number;
  vatMinor: number;
  totalMinor: number;
  /** WHT the client is expected to deduct from the fees (0 for individuals). */
  whtMinor: number;
  /** What the client actually pays in cash if they deduct WHT. */
  cashDueMinor: number;
}

/** Rounds half up to the nearest minor unit. */
const pct = (amountMinor: number, bp: number) => Math.floor((amountMinor * bp + 5000) / 10000);

export function computeFeeNoteTotals(
  lines: FeeNoteLineInput[],
  opts: { vatRegistered: boolean; vatRateBp: number; whtRateBp: number; billToType: BillToType },
): FeeNoteTotals {
  const feesMinor = lines.filter((l) => l.kind === 'FEE').reduce((s, l) => s + l.amountMinor, 0);
  const disbursementsMinor = lines.filter((l) => l.kind === 'DISBURSEMENT').reduce((s, l) => s + l.amountMinor, 0);
  const vatMinor = opts.vatRegistered ? pct(feesMinor, opts.vatRateBp) : 0;
  const totalMinor = feesMinor + disbursementsMinor + vatMinor;
  const whtMinor = opts.billToType === 'INDIVIDUAL' ? 0 : pct(feesMinor, opts.whtRateBp);
  return { feesMinor, disbursementsMinor, vatMinor, totalMinor, whtMinor, cashDueMinor: totalMinor - whtMinor };
}

/**
 * Where a fee note stands after its payments. WHT credit notes count only
 * against the WHT expected; everything else is cash.
 */
export function feeNotePosition(note: { totalMinor: number; whtMinor: number }, paidCashMinor: number, whtCreditedMinor: number) {
  const outstandingMinor = Math.max(note.totalMinor - paidCashMinor - whtCreditedMinor, 0);
  const whtOutstandingMinor = Math.max(note.whtMinor - whtCreditedMinor, 0);
  const cashOutstandingMinor = Math.max(outstandingMinor - whtOutstandingMinor, 0);
  let status: Exclude<FeeNoteStatus, 'CANCELLED'>;
  if (outstandingMinor === 0) status = 'PAID';
  else if (cashOutstandingMinor === 0) status = 'AWAITING_WHT_CREDIT';
  else if (paidCashMinor + whtCreditedMinor > 0) status = 'PART_PAID';
  else status = 'ISSUED';
  return { outstandingMinor, whtOutstandingMinor, cashOutstandingMinor, status };
}

export function formatFeeNoteNumber(prefix: string, year: number, seq: number): string {
  return `${prefix}${year}/${String(seq).padStart(4, '0')}`;
}

export const ScaleFeeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,40}$/),
  name: z.string().trim().min(3).max(120),
  /** Percentage of the consideration, in basis points (500 = 5%). */
  rateBp: z.number().int().min(1).max(5000),
  minimumMinor: z.number().int().min(0).max(1_000_000_000_000).default(0),
  note: z.string().trim().max(300).optional(),
});
export type ScaleFee = z.infer<typeof ScaleFeeSchema>;

export function computeScaleFee(considerationMinor: number, scale: Pick<ScaleFee, 'rateBp' | 'minimumMinor'>): number {
  return Math.max(pct(considerationMinor, scale.rateBp), scale.minimumMinor);
}

export const FeeNoteSettingsSchema = z.object({
  prefix: z.string().trim().regex(/^[A-Z0-9/-]{1,12}$/, 'Use capitals, digits, / or - (e.g. FN/).'),
  vatRegistered: z.boolean(),
  vatRateBp: RateBpSchema.default(NIGERIA_VAT_RATE_BP),
  tin: z.string().trim().max(40).optional(),
  whtRateBp: RateBpSchema,
  defaultDueDays: z.number().int().min(0).max(120).default(14),
  paymentInstructions: z.string().trim().max(1000).optional(),
  scales: z.array(ScaleFeeSchema).max(20).default([]),
});

export const PaystackKeySchema = z.object({
  secretKey: z.string().trim().regex(/^sk_(test|live)_[A-Za-z0-9]{20,80}$/, 'Paste the secret key from Paystack (starts with sk_test_ or sk_live_).'),
});

export const CreateFeeNoteSchema = z.object({
  feeEntryIds: z.array(z.string().uuid()).min(1).max(200),
  billToName: z.string().trim().min(2).max(200),
  billToAddress: z.string().trim().max(500).optional(),
  billToEmail: z.string().trim().email().max(200).optional(),
  billToType: BillToTypeSchema,
  issueDate: IsoDateSchema,
  dueDays: z.number().int().min(0).max(120),
  notes: z.string().trim().max(1000).optional(),
  shareWithClient: z.boolean().default(true),
});

export const PreviewFeeNoteSchema = CreateFeeNoteSchema.pick({ feeEntryIds: true, billToType: true });

export const RecordFeeNotePaymentSchema = z.object({
  method: ManualPaymentMethodSchema,
  amountMinor: AmountSchema,
  receivedOn: IsoDateSchema,
  reference: z.string().trim().min(2).max(120),
  evidenceDocumentVersionId: z.string().uuid().optional(),
});

export const ReversePaymentSchema = z.object({ reason: z.string().trim().min(5).max(500) });
export const CancelFeeNoteSchema = z.object({ reason: z.string().trim().min(5).max(500) });
export const PaystackVerifySchema = z.object({ reference: z.string().regex(/^LOS-[A-Za-z0-9-]{8,60}$/) });

// ----------------------------------------------------------------------------
// Bank transfer: where clients pay, and clients telling the firm they have paid
// ----------------------------------------------------------------------------

/** One of the firm's office (not client) bank accounts, printed on fee notes. */
export const OfficeBankAccountSchema = z
  .object({
    id: z.string().trim().regex(/^[a-z0-9-]{1,40}$/),
    bankName: z.string().trim().min(2).max(80),
    accountName: z.string().trim().min(2).max(120),
    accountNumber: z
      .string()
      .trim()
      .transform((v) => v.replace(/\s+/g, '').toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9]{6,34}$/, 'Account number: digits and letters only.')),
    currency: z.string().trim().regex(/^[A-Z]{3}$/).default('NGN'),
  })
  .refine((a) => a.currency !== 'NGN' || /^\d{10}$/.test(a.accountNumber), {
    message: 'A naira account number (NUBAN) has 10 digits.',
    path: ['accountNumber'],
  });
export type OfficeBankAccount = z.infer<typeof OfficeBankAccountSchema>;

export const OfficeBankAccountsSchema = z.object({
  accounts: z.array(OfficeBankAccountSchema).max(4),
});

export const PaymentNoticeStatusSchema = z.enum(['PENDING', 'CONFIRMED', 'REJECTED']);
export type PaymentNoticeStatus = z.infer<typeof PaymentNoticeStatusSchema>;
export const PAYMENT_NOTICE_STATUS_LABELS: Record<PaymentNoticeStatus, string> = {
  PENDING: 'Waiting for the firm to confirm',
  CONFIRMED: 'Confirmed',
  REJECTED: 'Not found',
};

/** A client telling the firm "I have paid this fee note by bank transfer". */
export const SubmitPaymentNoticeSchema = z.object({
  amountMinor: AmountSchema,
  paidOn: IsoDateSchema,
  payerName: z.string().trim().min(2).max(200),
  bankReference: z.string().trim().max(120).optional(),
  intakeDropId: z.string().uuid().optional(),
});

export const ConfirmPaymentNoticeSchema = z.object({
  amountMinor: AmountSchema,
  receivedOn: IsoDateSchema,
  reference: z.string().trim().min(2).max(120),
});
export const RejectPaymentNoticeSchema = z.object({ reason: z.string().trim().min(5).max(500) });
