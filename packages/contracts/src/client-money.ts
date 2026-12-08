import { z } from 'zod';
import { IsoDateSchema } from './court.js';

// Same values as CurrencyCodeSchema in index.ts (not imported, to avoid a cycle).
const CurrencyCodeSchema = z.enum(['NGN', 'USD', 'GBP', 'EUR']);

// ============================================================================
// CLIENT ACCOUNT (TRUST MONEY) LEDGER
//
// Money a firm holds for clients, kept per matter and per designated client
// bank account. Money in is posted straight away; money out (payments to
// third parties, transfers to the office account for fees, refunds) waits for
// a second person to approve it, and can never take a matter's balance in that
// account below zero. Entries are never edited or deleted: mistakes are
// reversed by a new entry.
// ============================================================================

export const ClientMoneyEntryTypeSchema = z.enum(['RECEIPT', 'PAYMENT', 'TRANSFER_TO_OFFICE', 'REFUND', 'REVERSAL']);
export type ClientMoneyEntryType = z.infer<typeof ClientMoneyEntryTypeSchema>;

export const CLIENT_MONEY_TYPE_LABELS: Record<ClientMoneyEntryType, string> = {
  RECEIPT: 'Received',
  PAYMENT: 'Paid to a third party',
  TRANSFER_TO_OFFICE: 'Transferred to office (fees)',
  REFUND: 'Refunded to client',
  REVERSAL: 'Reversal',
};

export const PayoutTypeSchema = z.enum(['PAYMENT', 'TRANSFER_TO_OFFICE', 'REFUND']);

/** Largest single amount: ₦10 trillion in kobo; keeps sums well inside bigint and JS safe integers. */
export const MAX_CLIENT_MONEY_MINOR = 1_000_000_000_000_000;
const AmountMinorSchema = z.number().int().positive().max(MAX_CLIENT_MONEY_MINOR);

export const CreateClientBankAccountSchema = z.object({
  name: z.string().trim().min(3).max(120),
  bankName: z.string().trim().min(2).max(120),
  accountNumberLast4: z.string().regex(/^\d{4}$/, 'Enter the last 4 digits only.'),
  currency: CurrencyCodeSchema,
});

export const RecordReceiptSchema = z.object({
  bankAccountId: z.string().uuid(),
  amountMinor: AmountMinorSchema,
  entryDate: IsoDateSchema,
  counterparty: z.string().trim().min(2).max(200),
  bankReference: z.string().trim().max(120).optional(),
  purpose: z.string().trim().min(3).max(500),
  evidenceDocumentVersionId: z.string().uuid().optional(),
  tellClient: z.boolean().default(true),
  /** How it came in. Cash over the legal limits needs an explanation. */
  receivedAs: z.enum(['TRANSFER', 'CASH', 'CHEQUE', 'OTHER']).default('TRANSFER'),
  cashNote: z.string().trim().min(10).max(500).optional(),
});

export const RequestPayoutSchema = z.object({
  entryType: PayoutTypeSchema,
  bankAccountId: z.string().uuid(),
  amountMinor: AmountMinorSchema,
  entryDate: IsoDateSchema,
  counterparty: z.string().trim().min(2).max(200),
  bankReference: z.string().trim().max(120).optional(),
  purpose: z.string().trim().min(3).max(500),
  feeEntryId: z.string().uuid().optional(),
  feeNoteId: z.string().uuid().optional(),
  evidenceDocumentVersionId: z.string().uuid().optional(),
});

export const DecidePayoutSchema = z.object({
  note: z.string().trim().max(500).optional(),
  bankReference: z.string().trim().max(120).optional(),
  tellClient: z.boolean().default(true),
});

export const RejectPayoutSchema = z.object({ note: z.string().trim().min(5).max(500) });

export const ReverseEntrySchema = z.object({
  reason: z.string().trim().min(5).max(500),
  entryDate: IsoDateSchema,
});

export const ReconcileSchema = z.object({
  periodEnd: IsoDateSchema,
  statementBalanceMinor: z.number().int().min(-MAX_CLIENT_MONEY_MINOR).max(MAX_CLIENT_MONEY_MINOR),
  explanation: z.string().trim().max(2000).optional(),
});

/** Days after which a balance with no movement is flagged as dormant. */
export const DORMANT_AFTER_DAYS = 365;
/** A client account not reconciled for this long is flagged. */
export const RECONCILE_EVERY_DAYS = 31;

/** "₦1,250,000.00" from kobo. */
export function formatMinor(amountMinor: number, currency: string): string {
  const symbol: Record<string, string> = { NGN: '₦', USD: '$', GBP: '£', EUR: '€' };
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${symbol[currency] ?? `${currency} `}${whole}.${cents}`;
}
