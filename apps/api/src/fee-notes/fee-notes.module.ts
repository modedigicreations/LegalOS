import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CancelFeeNoteSchema,
  ConfirmPaymentNoticeSchema,
  CreateFeeNoteSchema,
  OfficeBankAccountsSchema,
  RejectPaymentNoticeSchema,
  SubmitPaymentNoticeSchema,
  type OfficeBankAccount,
  FeeNoteSettingsSchema,
  NIGERIA_VAT_RATE_BP,
  PaystackKeySchema,
  PaystackVerifySchema,
  PreviewFeeNoteSchema,
  RecordFeeNotePaymentSchema,
  ReversePaymentSchema,
  computeFeeNoteTotals,
  formatFeeNoteNumber,
  formatMinor,
  type BillToType,
  type ScaleFee,
} from '@legalos/contracts';
import { withPortalContext, withSystemContext, withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  CurrentPortalUser,
  CurrentWorkspaceUser,
  DbService,
  PortalOnly,
  Public,
  RequirePermissions,
  type PortalClaims,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { lagosToday } from '../court/court.module.js';
import { publicWebUrl } from '../account/account.module.js';
import {
  FEE_NOTE_COLUMNS,
  applyFeeNotePayment,
  lockFeeNote,
  notePosition,
  type FeeNoteRow,
} from './fee-notes.ledger.js';
import { queueAutomaticUpdate } from '../client-updates/client-updates.module.js';

/**
 * Fee notes: numbered bills built from a matter's unbilled fee entries, with
 * VAT on professional fees, the withholding tax a corporate client deducts,
 * and every payment against them (bank, client account, Paystack, WHT credit
 * notes). An issued fee note is never edited: it is cancelled and reissued.
 */

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

const PAYSTACK_PURPOSE = 'paystack-secret-key';
const paystackBase = () => (process.env.PAYSTACK_API_BASE ?? 'https://api.paystack.co').replace(/\/+$/, '');

interface SettingsRow {
  prefix: string;
  seq_year: number;
  next_seq: number;
  vat_registered: boolean;
  vat_rate_bp: number;
  tin: string | null;
  wht_rate_bp: number;
  default_due_days: number;
  payment_instructions: string | null;
  scales: ScaleFee[];
  paystack_secret_enc: string | null;
  paystack_key_hint: string | null;
  bank_accounts: OfficeBankAccount[];
  bank_accounts_changed_at: Date | null;
}

const DEFAULT_SETTINGS: SettingsRow = {
  prefix: 'FN/',
  seq_year: 0,
  next_seq: 1,
  vat_registered: false,
  vat_rate_bp: NIGERIA_VAT_RATE_BP,
  tin: null,
  wht_rate_bp: 1000,
  default_due_days: 14,
  payment_instructions: null,
  scales: [],
  paystack_secret_enc: null,
  paystack_key_hint: null,
  bank_accounts: [],
  bank_accounts_changed_at: null,
};

async function loadSettings(client: PoolClient, lock = false): Promise<SettingsRow> {
  const res = await client.query<SettingsRow>(
    `SELECT prefix, seq_year, next_seq, vat_registered, vat_rate_bp, tin, wht_rate_bp, default_due_days,
            payment_instructions, scales, paystack_secret_enc, paystack_key_hint, bank_accounts, bank_accounts_changed_at
       FROM fee_note_settings ${lock ? 'FOR UPDATE' : ''}`,
  );
  return res.rows[0] ?? DEFAULT_SETTINGS;
}

async function loadMatter(client: PoolClient, matterId: string) {
  const res = await client.query<{ id: string; reference_code: string; title: string; currency: string; tenant_id: string }>(
    'SELECT id, reference_code, title, currency, tenant_id FROM matters WHERE id = $1',
    [matterId],
  );
  if (!res.rows[0]) throw new NotFoundException('Matter not found or access denied.');
  return res.rows[0];
}

interface EntryRow {
  id: string;
  entry_type: 'TIME' | 'FIXED_FEE' | 'DISBURSEMENT';
  description: string;
  work_date: string;
  amount_minor: string;
  currency: string;
  billable: boolean;
  status: string;
}

const kindOf = (e: Pick<EntryRow, 'entry_type'>) => (e.entry_type === 'DISBURSEMENT' ? 'DISBURSEMENT' : 'FEE') as 'FEE' | 'DISBURSEMENT';

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export function noteView(n: FeeNoteRow, today = lagosToday()) {
  const pos = notePosition(n);
  const open = n.status !== 'PAID' && n.status !== 'CANCELLED';
  return {
    id: n.id,
    matterId: n.matter_id,
    number: n.number,
    status: n.status,
    billToName: n.bill_to_name,
    billToAddress: n.bill_to_address,
    billToEmail: n.bill_to_email,
    billToType: n.bill_to_type,
    issueDate: n.issue_date,
    dueDate: n.due_date,
    currency: n.currency,
    feesMinor: Number(n.fees_minor),
    disbursementsMinor: Number(n.disbursements_minor),
    vatRateBp: n.vat_rate_bp,
    vatMinor: Number(n.vat_minor),
    whtRateBp: n.wht_rate_bp,
    whtMinor: Number(n.wht_minor),
    totalMinor: Number(n.total_minor),
    paidCashMinor: Number(n.paid_cash_minor),
    whtCreditedMinor: Number(n.wht_credited_minor),
    outstandingMinor: n.status === 'CANCELLED' ? 0 : pos.outstandingMinor,
    cashOutstandingMinor: n.status === 'CANCELLED' ? 0 : pos.cashOutstandingMinor,
    whtOutstandingMinor: n.status === 'CANCELLED' ? 0 : pos.whtOutstandingMinor,
    daysOverdue: open && pos.cashOutstandingMinor > 0 ? Math.max(daysBetween(n.due_date, today), 0) : 0,
    firmName: n.firm_name,
    firmTin: n.firm_tin,
    paymentInstructions: n.payment_instructions,
    payTo: n.pay_to ?? [],
    notes: n.notes,
    shareWithClient: n.share_with_client,
    createdAt: n.created_at,
    paidAt: n.paid_at,
    cancelledReason: n.cancelled_reason,
    cancelledAt: n.cancelled_at,
  };
}

const maskAccount = (a: OfficeBankAccount) => `${a.bankName} ••${a.accountNumber.slice(-4)} (${a.currency})`;

interface NoticeRow {
  id: string;
  matter_id: string;
  fee_note_id: string;
  amount_minor: string;
  paid_on: string;
  payer_name: string;
  bank_reference: string | null;
  intake_drop_id: string | null;
  status: 'PENDING' | 'CONFIRMED' | 'REJECTED';
  decision_note: string | null;
  decided_at: Date | null;
  created_at: Date;
  submitted_by_name?: string;
}

const NOTICE_COLUMNS = `x.id, x.matter_id, x.fee_note_id, x.amount_minor, to_char(x.paid_on, 'YYYY-MM-DD') AS paid_on, x.payer_name,
  x.bank_reference, x.intake_drop_id, x.status, x.decision_note, x.decided_at, x.created_at`;

function noticeView(x: NoticeRow) {
  return {
    id: x.id,
    matterId: x.matter_id,
    feeNoteId: x.fee_note_id,
    amountMinor: Number(x.amount_minor),
    paidOn: x.paid_on,
    payerName: x.payer_name,
    bankReference: x.bank_reference,
    hasProof: Boolean(x.intake_drop_id),
    status: x.status,
    decisionNote: x.decision_note,
    decidedAt: x.decided_at,
    createdAt: x.created_at,
    submittedByName: x.submitted_by_name,
  };
}

// ----------------------------------------------------------------------------
// Paystack
// ----------------------------------------------------------------------------

interface PaystackVerifyData {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  paid_at?: string;
}

async function paystackRequest<T>(secret: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${paystackBase()}${path}`, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ServiceUnavailableException('Could not reach Paystack. Try again in a moment.');
  }
  const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
  if (!res.ok || !json.status || !json.data) {
    throw new ServiceUnavailableException(`Paystack: ${json.message ?? `request failed (${res.status})`}`);
  }
  return json.data;
}

@Injectable()
export class FeeNotesService {
  private readonly logger = new Logger('FeeNotes');

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
    private readonly crypto: CryptoService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  private async wrappedDek(client: PoolClient, tenantId: string): Promise<string> {
    const res = await client.query<{ wrapped_dek: string }>('SELECT wrapped_dek FROM tenants WHERE id = $1', [tenantId]);
    if (!res.rows[0]) throw new NotFoundException('Workspace not found.');
    return res.rows[0].wrapped_dek;
  }

  private async paystackSecret(client: PoolClient, tenantId: string): Promise<string | null> {
    const s = await loadSettings(client);
    if (!s.paystack_secret_enc) return null;
    return this.crypto.decryptForTenant({
      tenantId,
      wrappedDek: await this.wrappedDek(client, tenantId),
      fieldPurpose: PAYSTACK_PURPOSE,
      envelope: s.paystack_secret_enc,
    });
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  async settings(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const s = await loadSettings(client);
      return {
        prefix: s.prefix,
        vatRegistered: s.vat_registered,
        vatRateBp: s.vat_rate_bp,
        tin: s.tin,
        whtRateBp: s.wht_rate_bp,
        defaultDueDays: s.default_due_days,
        paymentInstructions: s.payment_instructions,
        scales: s.scales,
        bankAccounts: s.bank_accounts,
        bankAccountsChangedAt: s.bank_accounts_changed_at,
        paystack: { configured: Boolean(s.paystack_secret_enc), keyHint: s.paystack_key_hint },
      };
    });
  }

  async saveSettings(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(FeeNoteSettingsSchema, raw);
    const ids = new Set(input.scales.map((x) => x.id));
    if (ids.size !== input.scales.length) throw new BadRequestException('scales: each scale needs its own id.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await client.query(
        `INSERT INTO fee_note_settings (tenant_id, prefix, vat_registered, vat_rate_bp, tin, wht_rate_bp, default_due_days,
                                        payment_instructions, scales, updated_by_user_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10, now())
         ON CONFLICT (tenant_id) DO UPDATE SET
           prefix = EXCLUDED.prefix, vat_registered = EXCLUDED.vat_registered, vat_rate_bp = EXCLUDED.vat_rate_bp,
           tin = EXCLUDED.tin, wht_rate_bp = EXCLUDED.wht_rate_bp, default_due_days = EXCLUDED.default_due_days,
           payment_instructions = EXCLUDED.payment_instructions, scales = EXCLUDED.scales,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [
          actor.tenantId,
          input.prefix,
          input.vatRegistered,
          input.vatRateBp,
          input.tin || null,
          input.whtRateBp,
          input.defaultDueDays,
          input.paymentInstructions || null,
          JSON.stringify(input.scales),
          actor.sub,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_SETTINGS_SAVED',
        entityType: 'fee_note_settings',
        entityId: actor.tenantId,
        payload: {
          prefix: input.prefix,
          vatRegistered: input.vatRegistered,
          vatRateBp: input.vatRateBp,
          whtRateBp: input.whtRateBp,
          scales: input.scales.length,
        },
      });
      return { saved: true };
    });
  }

  /**
   * Where clients pay. Changing it is a security action (fresh MFA, audited)
   * because a swapped account number is the classic way fee payments are stolen.
   */
  async setBankAccounts(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(OfficeBankAccountsSchema, raw);
    const ids = new Set(input.accounts.map((a) => a.id));
    const numbers = new Set(input.accounts.map((a) => a.accountNumber));
    if (ids.size !== input.accounts.length || numbers.size !== input.accounts.length) {
      throw new BadRequestException('accounts: each account must be listed once.');
    }
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await client.query(`INSERT INTO fee_note_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [
        actor.tenantId,
      ]);
      const before = await loadSettings(client, true);
      await client.query(
        `UPDATE fee_note_settings SET bank_accounts = $1::jsonb, bank_accounts_changed_at = now(),
                updated_by_user_id = $2, updated_at = now()`,
        [JSON.stringify(input.accounts), actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_BANK_ACCOUNTS_CHANGED',
        entityType: 'fee_note_settings',
        entityId: actor.tenantId,
        payload: { before: before.bank_accounts.map(maskAccount), after: input.accounts.map(maskAccount) },
      });
      return { saved: true, accounts: input.accounts };
    });
  }

  async setPaystackKey(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(PaystackKeySchema, raw);
    // Check the key works before keeping it.
    await paystackRequest<unknown>(input.secretKey, '/bank?perPage=1').catch(() => {
      throw new BadRequestException('Paystack did not accept that secret key.');
    });
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const envelope = this.crypto.encryptForTenant({
        tenantId: actor.tenantId,
        wrappedDek: await this.wrappedDek(client, actor.tenantId),
        fieldPurpose: PAYSTACK_PURPOSE,
        plaintext: input.secretKey,
      });
      const hint = `${input.secretKey.startsWith('sk_live_') ? 'Live' : 'Test'} key ending ${input.secretKey.slice(-4)}`;
      await client.query(
        `INSERT INTO fee_note_settings (tenant_id, paystack_secret_enc, paystack_key_hint, updated_by_user_id)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (tenant_id) DO UPDATE SET paystack_secret_enc = EXCLUDED.paystack_secret_enc,
           paystack_key_hint = EXCLUDED.paystack_key_hint, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [actor.tenantId, envelope, hint, actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'PAYSTACK_KEY_SET',
        entityType: 'fee_note_settings',
        entityId: actor.tenantId,
        payload: { hint },
      });
      return { configured: true, keyHint: hint };
    });
  }

  async removePaystackKey(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await client.query(
        `UPDATE fee_note_settings SET paystack_secret_enc = NULL, paystack_key_hint = NULL, updated_by_user_id = $1, updated_at = now()`,
        [actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'PAYSTACK_KEY_REMOVED',
        entityType: 'fee_note_settings',
        entityId: actor.tenantId,
        payload: {},
      });
      return { configured: false };
    });
  }

  // -------------------------------------------------------------------------
  // Firm view
  // -------------------------------------------------------------------------

  async list(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const today = lagosToday();
      const res = await client.query<FeeNoteRow & { reference_code: string; title: string }>(
        `SELECT ${FEE_NOTE_COLUMNS}, m.reference_code, m.title
           FROM fee_notes n JOIN matters m ON m.id = n.matter_id
          ORDER BY n.created_at DESC LIMIT 500`,
      );
      const notes = res.rows.map((n) => ({ ...noteView(n, today), matter: { id: n.matter_id, referenceCode: n.reference_code, title: n.title } }));
      // Aged debtors: cash still owed, by how far past the due date.
      const buckets = new Map<string, { currency: string; current: number; d1_30: number; d31_60: number; d61_90: number; d90plus: number; whtAwaited: number }>();
      for (const n of notes) {
        if (n.status === 'PAID' || n.status === 'CANCELLED') continue;
        const b = buckets.get(n.currency) ?? { currency: n.currency, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, whtAwaited: 0 };
        const d = n.daysOverdue;
        const amt = n.cashOutstandingMinor;
        if (d === 0) b.current += amt;
        else if (d <= 30) b.d1_30 += amt;
        else if (d <= 60) b.d31_60 += amt;
        else if (d <= 90) b.d61_90 += amt;
        else b.d90plus += amt;
        b.whtAwaited += n.whtOutstandingMinor;
        buckets.set(n.currency, b);
      }
      const pending = await client.query<NoticeRow & { number: string; reference_code: string }>(
        `SELECT ${NOTICE_COLUMNS}, n.number, m.reference_code, u.full_name AS submitted_by_name
           FROM fee_note_payment_notices x
           JOIN fee_notes n ON n.id = x.fee_note_id
           JOIN matters m ON m.id = x.matter_id
           LEFT JOIN users u ON u.id = x.submitted_by_user_id
          WHERE x.status = 'PENDING' ORDER BY x.created_at LIMIT 200`,
      );
      return {
        today,
        notes,
        aged: [...buckets.values()],
        paymentsToConfirm: pending.rows.map((x) => ({
          ...noticeView(x),
          number: x.number,
          referenceCode: x.reference_code,
          currency: notes.find((n) => n.id === x.fee_note_id)?.currency ?? 'NGN',
        })),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Matter
  // -------------------------------------------------------------------------

  private async unbilled(client: PoolClient, matterId: string) {
    const res = await client.query<EntryRow>(
      `SELECT f.id, f.entry_type, f.description, to_char(f.work_date, 'YYYY-MM-DD') AS work_date, f.amount_minor,
              f.currency, f.billable, f.status
         FROM fee_entries f
        WHERE f.matter_id = $1 AND f.status = 'UNBILLED' AND f.billable
          AND NOT EXISTS (SELECT 1 FROM fee_note_lines l WHERE l.fee_entry_id = f.id AND l.active)
        ORDER BY f.work_date, f.created_at`,
      [matterId],
    );
    return res.rows;
  }

  async forMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const s = await loadSettings(client);
      const notes = await client.query<FeeNoteRow>(
        `SELECT ${FEE_NOTE_COLUMNS} FROM fee_notes n WHERE n.matter_id = $1 ORDER BY n.created_at DESC`,
        [matterId],
      );
      const entries = await this.unbilled(client, matterId);
      const client_ = await client.query<{ full_name: string; email: string }>(
        `SELECT u.full_name, u.email FROM matter_parties p JOIN users u ON u.id = p.user_id
          WHERE p.matter_id = $1 AND p.party_role = 'CLIENT' LIMIT 1`,
        [matterId],
      );
      return {
        currency: matter.currency,
        settings: {
          vatRegistered: s.vat_registered,
          vatRateBp: s.vat_rate_bp,
          whtRateBp: s.wht_rate_bp,
          defaultDueDays: s.default_due_days,
          paystackConfigured: Boolean(s.paystack_secret_enc),
          bankAccountsForCurrency: s.bank_accounts.filter((a) => a.currency === matter.currency).length,
        },
        notices: (
          await client.query<NoticeRow>(
            `SELECT ${NOTICE_COLUMNS}, u.full_name AS submitted_by_name
               FROM fee_note_payment_notices x LEFT JOIN users u ON u.id = x.submitted_by_user_id
              WHERE x.matter_id = $1 ORDER BY x.created_at DESC LIMIT 200`,
            [matterId],
          )
        ).rows.map(noticeView),
        suggestedBillTo: client_.rows[0] ? { name: client_.rows[0].full_name, email: client_.rows[0].email } : null,
        notes: notes.rows.map((n) => noteView(n)),
        unbilled: entries.map((e) => ({
          id: e.id,
          kind: kindOf(e),
          description: e.description,
          workDate: e.work_date,
          amountMinor: Number(e.amount_minor),
          currency: e.currency,
        })),
      };
    });
  }

  private async pickEntries(client: PoolClient, matterId: string, ids: string[], currency: string) {
    const unique = [...new Set(ids)];
    const res = await client.query<EntryRow>(
      `SELECT f.id, f.entry_type, f.description, to_char(f.work_date, 'YYYY-MM-DD') AS work_date, f.amount_minor,
              f.currency, f.billable, f.status
         FROM fee_entries f WHERE f.matter_id = $1 AND f.id = ANY($2::uuid[])
        ORDER BY f.work_date, f.created_at
        FOR UPDATE`,
      [matterId, unique],
    );
    if (res.rows.length !== unique.length) throw new BadRequestException('feeEntryIds: every entry must be on this matter.');
    for (const e of res.rows) {
      if (e.status !== 'UNBILLED') throw new ConflictException(`"${e.description}" has already been billed or settled.`);
      if (!e.billable) throw new ConflictException(`"${e.description}" is marked not billable.`);
      if (e.currency !== currency) throw new ConflictException(`"${e.description}" is in ${e.currency}, not ${currency}.`);
    }
    const onNote = await client.query('SELECT 1 FROM fee_note_lines WHERE fee_entry_id = ANY($1::uuid[]) AND active', [unique]);
    if (onNote.rowCount) throw new ConflictException('One of those entries is already on a fee note.');
    return res.rows;
  }

  async preview(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(PreviewFeeNoteSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const s = await loadSettings(client);
      const rows = await this.pickEntries(client, matterId, input.feeEntryIds, matter.currency);
      return computeFeeNoteTotals(
        rows.map((e) => ({ kind: kindOf(e), amountMinor: Number(e.amount_minor) })),
        { vatRegistered: s.vat_registered, vatRateBp: s.vat_rate_bp, whtRateBp: s.wht_rate_bp, billToType: input.billToType },
      );
    });
  }

  async create(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CreateFeeNoteSchema, raw);
    if (input.issueDate > lagosToday()) throw new BadRequestException('issueDate: a fee note cannot be dated in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      // Make sure a settings row exists, then lock it to number the note.
      await client.query(
        `INSERT INTO fee_note_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`,
        [actor.tenantId],
      );
      const s = await loadSettings(client, true);
      const rows = await this.pickEntries(client, matterId, input.feeEntryIds, matter.currency);
      const lines = rows.map((e) => ({ kind: kindOf(e), amountMinor: Number(e.amount_minor) }));
      const totals = computeFeeNoteTotals(lines, {
        vatRegistered: s.vat_registered,
        vatRateBp: s.vat_rate_bp,
        whtRateBp: s.wht_rate_bp,
        billToType: input.billToType as BillToType,
      });
      if (totals.totalMinor <= 0) throw new BadRequestException('A fee note must be for more than nothing.');
      const year = Number(input.issueDate.slice(0, 4));
      const seq = s.seq_year === year ? s.next_seq : 1;
      const number = formatFeeNoteNumber(s.prefix, year, seq);
      await client.query('UPDATE fee_note_settings SET seq_year = $1, next_seq = $2', [year, seq + 1]);
      const firm = await client.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [actor.tenantId]);
      const ins = await client.query<{ id: string }>(
        `INSERT INTO fee_notes (tenant_id, matter_id, number, bill_to_name, bill_to_address, bill_to_email, bill_to_type,
           issue_date, due_date, currency, fees_minor, disbursements_minor, vat_rate_bp, vat_minor, wht_rate_bp, wht_minor,
           total_minor, firm_name, firm_tin, payment_instructions, notes, share_with_client, issued_by_user_id, pay_to)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9::date,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          number,
          input.billToName,
          input.billToAddress || null,
          input.billToEmail || null,
          input.billToType,
          input.issueDate,
          addDays(input.issueDate, input.dueDays),
          matter.currency,
          totals.feesMinor,
          totals.disbursementsMinor,
          s.vat_registered ? s.vat_rate_bp : 0,
          totals.vatMinor,
          input.billToType === 'INDIVIDUAL' ? 0 : s.wht_rate_bp,
          totals.whtMinor,
          totals.totalMinor,
          firm.rows[0]?.name ?? 'Law firm',
          s.tin,
          s.payment_instructions,
          input.notes || null,
          input.shareWithClient,
          actor.sub,
          JSON.stringify(s.bank_accounts.filter((a) => a.currency === matter.currency)),
        ],
      );
      const noteId = ins.rows[0]!.id;
      for (const e of rows) {
        await client.query(
          `INSERT INTO fee_note_lines (tenant_id, matter_id, fee_note_id, fee_entry_id, kind, description, work_date, amount_minor)
           VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8)`,
          [actor.tenantId, matterId, noteId, e.id, kindOf(e), e.description, e.work_date, e.amount_minor],
        );
      }
      await client.query(
        `UPDATE fee_entries SET status = 'INVOICED', invoice_reference = $1, status_note = 'On fee note',
                status_changed_by_user_id = $2, status_changed_at = now()
          WHERE id = ANY($3::uuid[])`,
        [number, actor.sub, rows.map((e) => e.id)],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_ISSUED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { number, ...totals, currency: matter.currency, entries: rows.length, billToType: input.billToType },
      });
      if (input.shareWithClient) {
        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
           VALUES ($1,$2,'FEE_NOTE_ISSUED',$3,'Your legal team','SELECTED_PARTY_ROLES',ARRAY['CLIENT'])`,
          [actor.tenantId, matterId, `Fee note ${number} for ${formatMinor(totals.totalMinor, matter.currency)} issued.`],
        );
        await queueAutomaticUpdate(client, {
          tenantId: actor.tenantId,
          matterId,
          kind: 'FEE_NOTE_ISSUED',
          body: `Fee note ${number} for ${formatMinor(totals.totalMinor, matter.currency)} has been issued. You can view it, and the account to pay into, in your portal.`,
          audienceRoles: ['CLIENT'],
        });
      }
      return { id: noteId, number, ...totals };
    });
  }

  async detail(actor: WorkspaceClaims, matterId: string, noteId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      return this.noteDocument(client, matterId, noteId, true);
    });
  }

  /** The fee note as a document: header, lines and payments. */
  private async noteDocument(client: PoolClient, matterId: string, noteId: string, internal: boolean) {
    const res = await client.query<FeeNoteRow>(
      `SELECT ${FEE_NOTE_COLUMNS} FROM fee_notes n WHERE n.id = $1 AND n.matter_id = $2`,
      [noteId, matterId],
    );
    const n = res.rows[0];
    if (!n) throw new NotFoundException('Fee note not found.');
    const lines = await client.query<{ id: string; kind: string; description: string; work_date: string; amount_minor: string }>(
      `SELECT id, kind, description, to_char(work_date, 'YYYY-MM-DD') AS work_date, amount_minor
         FROM fee_note_lines WHERE fee_note_id = $1 ORDER BY kind DESC, work_date, id`,
      [noteId],
    );
    const pays = await client.query<{
      id: string;
      method: string;
      amount_minor: string;
      received_on: string;
      reference: string;
      reversal_of_id: string | null;
      reason: string | null;
      created_at: Date;
      reversed: boolean;
    }>(
      `SELECT p.id, p.method, p.amount_minor, to_char(p.received_on, 'YYYY-MM-DD') AS received_on, p.reference,
              p.reversal_of_id, p.reason, p.created_at,
              EXISTS (SELECT 1 FROM fee_note_payments r WHERE r.reversal_of_id = p.id) AS reversed
         FROM fee_note_payments p WHERE p.fee_note_id = $1 ORDER BY p.created_at`,
      [noteId],
    );
    const matter = await client.query<{ reference_code: string; title: string }>(
      'SELECT reference_code, title FROM matters WHERE id = $1',
      [matterId],
    );
    let unapplied = 0;
    if (internal) {
      const u = await client.query<{ total: string }>(
        `SELECT coalesce(sum(unapplied_minor), 0) AS total FROM fee_note_paystack_attempts WHERE fee_note_id = $1`,
        [noteId],
      );
      unapplied = Number(u.rows[0]!.total);
    }
    return {
      note: noteView(n),
      matter: { id: matterId, referenceCode: matter.rows[0]?.reference_code ?? '', title: matter.rows[0]?.title ?? '' },
      lines: lines.rows.map((l) => ({
        id: l.id,
        kind: l.kind,
        description: l.description,
        workDate: l.work_date,
        amountMinor: Number(l.amount_minor),
      })),
      payments: pays.rows.map((p) => ({
        id: p.id,
        method: p.method,
        amountMinor: Number(p.amount_minor) * (p.reversal_of_id ? -1 : 1),
        receivedOn: p.received_on,
        reference: internal ? p.reference : p.method === 'PAYSTACK' ? p.reference : undefined,
        isReversal: Boolean(p.reversal_of_id),
        reversed: p.reversed,
        reason: internal ? p.reason : undefined,
      })),
      unappliedOnlineMinor: unapplied,
    };
  }

  async recordPayment(actor: WorkspaceClaims, matterId: string, noteId: string, raw: unknown) {
    const input = parseOrThrow(RecordFeeNotePaymentSchema, raw);
    if (input.receivedOn > lagosToday()) throw new BadRequestException('receivedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const note = await lockFeeNote(client, matterId, noteId);
      if (input.receivedOn < note.issue_date) throw new BadRequestException('receivedOn: before the fee note was issued.');
      if (input.evidenceDocumentVersionId) {
        const ev = await client.query('SELECT 1 FROM document_versions WHERE id = $1 AND matter_id = $2', [
          input.evidenceDocumentVersionId,
          matterId,
        ]);
        if (!ev.rowCount) throw new BadRequestException('Evidence must be a document in this Matter Vault.');
      }
      await this.assertNoPendingClash(client, note, input.amountMinor, input.method);
      const r = await applyFeeNotePayment(client, note, {
        method: input.method,
        amountMinor: input.amountMinor,
        receivedOn: input.receivedOn,
        reference: input.reference,
        recordedByUserId: actor.sub,
        evidenceDocumentVersionId: input.evidenceDocumentVersionId ?? null,
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_PAYMENT_RECORDED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { paymentId: r.paymentId, method: input.method, amountMinor: input.amountMinor, status: r.status },
      });
      return r;
    });
  }

  /**
   * Cash already promised to this note by client-account transfers waiting for
   * approval. Recording more than what is left would make those transfers
   * impossible to approve later.
   */
  private async assertNoPendingClash(client: PoolClient, note: FeeNoteRow, amountMinor: number, method: string) {
    if (method === 'WHT_CREDIT_NOTE') return;
    const pending = await client.query<{ total: string }>(
      `SELECT coalesce(sum(amount_minor), 0) AS total FROM client_money_entries
        WHERE fee_note_id = $1 AND status = 'PENDING_APPROVAL'`,
      [note.id],
    );
    const waiting = Number(pending.rows[0]!.total);
    if (!waiting) return;
    const room = notePosition(note).cashOutstandingMinor - waiting;
    if (amountMinor > room) {
      throw new ConflictException(
        `TRANSFER_PENDING: ${formatMinor(waiting, note.currency)} is already waiting for approval as a transfer from the client account for this fee note. Reject that transfer first, or record at most ${formatMinor(Math.max(room, 0), note.currency)}.`,
      );
    }
  }

  private async lockNotice(client: PoolClient, noteId: string, noticeId: string) {
    const res = await client.query<NoticeRow>(
      `SELECT ${NOTICE_COLUMNS} FROM fee_note_payment_notices x WHERE x.id = $1 AND x.fee_note_id = $2 FOR UPDATE`,
      [noticeId, noteId],
    );
    const x = res.rows[0];
    if (!x) throw new NotFoundException('Payment notice not found.');
    if (x.status !== 'PENDING') throw new ConflictException('That payment notice has already been dealt with.');
    return x;
  }

  /** The firm found the client's transfer on its bank statement: record it on the fee note. */
  async confirmNotice(actor: WorkspaceClaims, matterId: string, noteId: string, noticeId: string, raw: unknown) {
    const input = parseOrThrow(ConfirmPaymentNoticeSchema, raw);
    if (input.receivedOn > lagosToday()) throw new BadRequestException('receivedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const note = await lockFeeNote(client, matterId, noteId);
      const notice = await this.lockNotice(client, noteId, noticeId);
      if (input.receivedOn < note.issue_date) throw new BadRequestException('receivedOn: before the fee note was issued.');
      await this.assertNoPendingClash(client, note, input.amountMinor, 'BANK_TRANSFER');
      const r = await applyFeeNotePayment(client, note, {
        method: 'BANK_TRANSFER',
        amountMinor: input.amountMinor,
        receivedOn: input.receivedOn,
        reference: input.reference,
        recordedByUserId: actor.sub,
        evidenceDocumentVersionId: null,
      });
      await client.query(
        `UPDATE fee_note_payment_notices SET status = 'CONFIRMED', payment_id = $1, decided_by_user_id = $2, decided_at = now()
          WHERE id = $3`,
        [r.paymentId, actor.sub, notice.id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_PAYMENT_NOTICE_CONFIRMED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { noticeId, paymentId: r.paymentId, amountMinor: input.amountMinor, clientSaid: Number(notice.amount_minor) },
      });
      if (note.share_with_client) {
        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
           VALUES ($1,$2,'FEE_NOTE_PAYMENT_RECEIVED',$3,'Your legal team','SELECTED_PARTY_ROLES',ARRAY['CLIENT'])`,
          [
            actor.tenantId,
            matterId,
            `Payment of ${formatMinor(input.amountMinor, note.currency)} received for fee note ${note.number}.`,
          ],
        );
        await queueAutomaticUpdate(client, {
          tenantId: actor.tenantId,
          matterId,
          kind: 'FEE_NOTE_PAYMENT_RECEIVED',
          body: `Payment of ${formatMinor(input.amountMinor, note.currency)} received for fee note ${note.number}. Thank you.`,
          audienceRoles: ['CLIENT'],
        });
      }
      return r;
    });
  }

  /** The firm could not find the transfer; the client sees the reason. */
  async rejectNotice(actor: WorkspaceClaims, matterId: string, noteId: string, noticeId: string, raw: unknown) {
    const input = parseOrThrow(RejectPaymentNoticeSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      await lockFeeNote(client, matterId, noteId);
      const notice = await this.lockNotice(client, noteId, noticeId);
      await client.query(
        `UPDATE fee_note_payment_notices SET status = 'REJECTED', decision_note = $1, decided_by_user_id = $2, decided_at = now()
          WHERE id = $3`,
        [input.reason, actor.sub, notice.id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_PAYMENT_NOTICE_REJECTED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { noticeId, reason: input.reason },
      });
      return { id: notice.id, status: 'REJECTED' as const };
    });
  }

  async reversePayment(actor: WorkspaceClaims, matterId: string, noteId: string, paymentId: string, raw: unknown) {
    const input = parseOrThrow(ReversePaymentSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const note = await lockFeeNote(client, matterId, noteId);
      if (note.status === 'PAID') {
        throw new ConflictException('FEE_NOTE_FINAL: this fee note is paid in full and closed. Record any refund separately.');
      }
      const res = await client.query<{ method: string; amount_minor: string; reversal_of_id: string | null; reversed: boolean }>(
        `SELECT p.method, p.amount_minor, p.reversal_of_id,
                EXISTS (SELECT 1 FROM fee_note_payments r WHERE r.reversal_of_id = p.id) AS reversed
           FROM fee_note_payments p WHERE p.id = $1 AND p.fee_note_id = $2`,
        [paymentId, noteId],
      );
      const p = res.rows[0];
      if (!p) throw new NotFoundException('Payment not found.');
      if (p.reversal_of_id) throw new ConflictException('A reversal cannot itself be reversed.');
      if (p.reversed) throw new ConflictException('This payment has already been reversed.');
      if (p.method === 'CLIENT_ACCOUNT' || p.method === 'PAYSTACK') {
        throw new ConflictException('Payments from the client account or Paystack cannot be reversed here.');
      }
      const r = await applyFeeNotePayment(client, note, {
        method: p.method as 'BANK_TRANSFER',
        amountMinor: Number(p.amount_minor),
        receivedOn: lagosToday(),
        reference: `Reversal`,
        recordedByUserId: actor.sub,
        reversalOf: { id: paymentId, reason: input.reason },
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_PAYMENT_REVERSED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { paymentId, amountMinor: Number(p.amount_minor), reason: input.reason },
      });
      return r;
    });
  }

  async cancel(actor: WorkspaceClaims, matterId: string, noteId: string, raw: unknown) {
    const input = parseOrThrow(CancelFeeNoteSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const note = await lockFeeNote(client, matterId, noteId);
      if (note.status === 'CANCELLED') return { id: noteId, status: 'CANCELLED' as const };
      if (Number(note.paid_cash_minor) !== 0 || Number(note.wht_credited_minor) !== 0) {
        throw new ConflictException('Payments have been recorded on this fee note. Reverse them before cancelling.');
      }
      const pending = await client.query(
        `SELECT 1 FROM client_money_entries WHERE fee_note_id = $1 AND status = 'PENDING_APPROVAL'`,
        [noteId],
      );
      if (pending.rowCount) throw new ConflictException('A client account transfer for this fee note is waiting for approval.');
      await client.query(
        `UPDATE fee_notes SET status = 'CANCELLED', cancelled_reason = $1, cancelled_by_user_id = $2, cancelled_at = now()
          WHERE id = $3`,
        [input.reason, actor.sub, noteId],
      );
      const entries = await client.query<{ fee_entry_id: string }>(
        `UPDATE fee_note_lines SET active = false WHERE fee_note_id = $1 AND active RETURNING fee_entry_id`,
        [noteId],
      );
      await client.query(
        `UPDATE fee_entries SET status = 'UNBILLED', invoice_reference = NULL, status_note = $1,
                status_changed_by_user_id = $2, status_changed_at = now()
          WHERE id = ANY($3::uuid[]) AND status = 'INVOICED'`,
        [`Fee note ${note.number} cancelled`, actor.sub, entries.rows.map((e) => e.fee_entry_id)],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'FEE_NOTE_CANCELLED',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { number: note.number, reason: input.reason },
      });
      if (note.share_with_client) {
        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
           VALUES ($1,$2,'FEE_NOTE_CANCELLED',$3,'Your legal team','SELECTED_PARTY_ROLES',ARRAY['CLIENT'])`,
          [actor.tenantId, matterId, `Fee note ${note.number} was cancelled.`],
        );
      }
      return { id: noteId, status: 'CANCELLED' as const };
    });
  }

  // -------------------------------------------------------------------------
  // Portal and Paystack
  // -------------------------------------------------------------------------

  /** Resolves the firm behind a matter the portal user can see. */
  private async portalMatterTenant(portal: PortalClaims, matterId: string): Promise<string> {
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const res = await client.query<{ tenant_id: string }>('SELECT tenant_id FROM matters WHERE id = $1', [matterId]);
      if (!res.rows[0]) throw new NotFoundException('Matter not found.');
      return res.rows[0].tenant_id;
    });
  }

  async portalList(portal: PortalClaims, matterId: string) {
    const tenantId = await this.portalMatterTenant(portal, matterId);
    const notes = await withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const res = await client.query<FeeNoteRow>(
        `SELECT ${FEE_NOTE_COLUMNS} FROM fee_notes n WHERE n.matter_id = $1 ORDER BY n.created_at DESC`,
        [matterId],
      );
      return res.rows.map((n) => noteView(n));
    });
    const online = await withSystemContext(this.db.pool, tenantId, async (client) => {
      const s = await loadSettings(client);
      return Boolean(s.paystack_secret_enc);
    });
    const notices = await withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const res = await client.query<NoticeRow>(
        `SELECT ${NOTICE_COLUMNS} FROM fee_note_payment_notices x WHERE x.matter_id = $1 ORDER BY x.created_at DESC`,
        [matterId],
      );
      return res.rows.map(noticeView);
    });
    return { onlinePayment: online, notes, notices };
  }

  async portalDocument(portal: PortalClaims, matterId: string, noteId: string) {
    return withPortalContext(this.db.pool, { userId: portal.sub }, (client) => this.noteDocument(client, matterId, noteId, false));
  }

  /** The client says they have paid by bank transfer. Nothing is recorded until the firm confirms it. */
  async portalNotice(portal: PortalClaims, matterId: string, noteId: string, raw: unknown) {
    const input = parseOrThrow(SubmitPaymentNoticeSchema, raw);
    if (input.paidOn > lagosToday()) throw new BadRequestException('paidOn: cannot be in the future.');
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const res = await client.query<FeeNoteRow>(
        `SELECT ${FEE_NOTE_COLUMNS} FROM fee_notes n WHERE n.id = $1 AND n.matter_id = $2`,
        [noteId, matterId],
      );
      const note = res.rows[0];
      if (!note) throw new NotFoundException('Fee note not found.');
      if (note.status === 'PAID' || note.status === 'CANCELLED') throw new ConflictException('This fee note has nothing left to pay.');
      if (input.paidOn < note.issue_date) throw new BadRequestException('paidOn: before the fee note was issued.');
      const pos = notePosition(note);
      if (input.amountMinor > pos.cashOutstandingMinor) {
        throw new BadRequestException(`That is more than the ${formatMinor(pos.cashOutstandingMinor, note.currency)} left to pay.`);
      }
      const pending = await client.query(
        `SELECT 1 FROM fee_note_payment_notices WHERE fee_note_id = $1 AND status = 'PENDING'`,
        [noteId],
      );
      if ((pending.rowCount ?? 0) >= 3) {
        throw new ConflictException('The firm has not yet checked your earlier payments. Please wait for them first.');
      }
      if (input.intakeDropId) {
        const drop = await client.query(
          `SELECT 1 FROM portal_intake_drops WHERE id = $1 AND matter_id = $2 AND submitted_by_user_id = $3`,
          [input.intakeDropId, matterId, portal.sub],
        );
        if (!drop.rowCount) throw new BadRequestException('intakeDropId: not a file you sent on this matter.');
      }
      const ins = await client.query<{ id: string }>(
        `INSERT INTO fee_note_payment_notices (tenant_id, matter_id, fee_note_id, submitted_by_user_id, amount_minor, paid_on,
           payer_name, bank_reference, intake_drop_id)
         VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9) RETURNING id`,
        [
          note.tenant_id,
          matterId,
          noteId,
          portal.sub,
          input.amountMinor,
          input.paidOn,
          input.payerName,
          input.bankReference || null,
          input.intakeDropId ?? null,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: note.tenant_id,
        matterId,
        actorUserId: portal.sub,
        actorMode: 'PORTAL',
        action: 'FEE_NOTE_PAYMENT_NOTICE_SENT',
        entityType: 'fee_note',
        entityId: noteId,
        payload: { noticeId: ins.rows[0]!.id, amountMinor: input.amountMinor, paidOn: input.paidOn, proof: Boolean(input.intakeDropId) },
      });
      return { id: ins.rows[0]!.id, status: 'PENDING' as const };
    });
  }

  async portalPay(portal: PortalClaims, matterId: string, noteId: string) {
    const tenantId = await this.portalMatterTenant(portal, matterId);
    // The portal user must be able to see this fee note.
    const visible = await withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const r = await client.query('SELECT 1 FROM fee_notes WHERE id = $1 AND matter_id = $2', [noteId, matterId]);
      return Boolean(r.rowCount);
    });
    if (!visible) throw new NotFoundException('Fee note not found.');
    const prepared = await withSystemContext(this.db.pool, tenantId, async (client) => {
      const secret = await this.paystackSecret(client, tenantId);
      if (!secret) throw new ConflictException('Your lawyers have not set up online payment. Use the bank details on the fee note.');
      const note = await lockFeeNote(client, matterId, noteId);
      const pos = notePosition(note);
      if (note.status === 'CANCELLED' || pos.cashOutstandingMinor <= 0) throw new ConflictException('Nothing is due on this fee note.');
      const reference = `LOS-${noteId.slice(0, 8)}-${randomBytes(9).toString('base64url')}`;
      await client.query(
        `INSERT INTO fee_note_paystack_attempts (tenant_id, matter_id, fee_note_id, reference, amount_minor, currency, portal_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenantId, matterId, noteId, reference, pos.cashOutstandingMinor, note.currency, portal.sub],
      );
      return { secret, reference, amount: pos.cashOutstandingMinor, currency: note.currency, number: note.number };
    });
    const data = await paystackRequest<{ authorization_url: string; reference: string }>(prepared.secret, '/transaction/initialize', {
      method: 'POST',
      body: {
        email: portal.email,
        amount: prepared.amount,
        currency: prepared.currency,
        reference: prepared.reference,
        callback_url: `${publicWebUrl()}/portal/matters/${matterId}?paystack=1`,
        metadata: { fee_note_id: noteId, fee_note_number: prepared.number },
      },
    });
    const url = new URL(data.authorization_url);
    if (url.protocol !== 'https:' || !/(^|\.)paystack\.(com|co)$/.test(url.hostname)) {
      if (!process.env.PAYSTACK_API_BASE) throw new ServiceUnavailableException('Paystack returned an unexpected payment address.');
    }
    return { authorizationUrl: data.authorization_url, reference: prepared.reference, amountMinor: prepared.amount };
  }

  async portalVerify(portal: PortalClaims, matterId: string, raw: unknown) {
    const { reference } = parseOrThrow(PaystackVerifySchema, raw);
    const tenantId = await this.portalMatterTenant(portal, matterId);
    const owned = await withSystemContext(this.db.pool, tenantId, async (client) => {
      const r = await client.query(
        'SELECT 1 FROM fee_note_paystack_attempts WHERE reference = $1 AND matter_id = $2 AND portal_user_id = $3',
        [reference, matterId, portal.sub],
      );
      return Boolean(r.rowCount);
    });
    if (!owned) throw new NotFoundException('Payment not found.');
    return this.settleFromPaystack(tenantId, reference);
  }

  /** Webhook: authenticated by Paystack's HMAC signature with the firm's secret key. */
  async webhook(rawBody: Buffer | undefined, signature: string | undefined) {
    if (!rawBody || !signature) throw new UnauthorizedException('Missing signature.');
    let event: { event?: string; data?: { reference?: string } };
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid JSON.');
    }
    const reference = event.data?.reference;
    if (typeof reference !== 'string' || !/^LOS-[A-Za-z0-9_-]{8,60}$/.test(reference)) return { ignored: true };
    const tenantRes = await this.db.pool.query<{ tenant_id: string | null }>(
      'SELECT legalos_paystack_attempt_tenant($1) AS tenant_id',
      [reference],
    );
    const tenantId = tenantRes.rows[0]?.tenant_id;
    if (!tenantId) return { ignored: true };
    const secret = await withSystemContext(this.db.pool, tenantId, (client) => this.paystackSecret(client, tenantId));
    if (!secret) throw new UnauthorizedException('Online payment is not set up.');
    const expected = createHmac('sha512', secret).update(rawBody).digest();
    const given = Buffer.from(signature, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new UnauthorizedException('Bad signature.');
    }
    if (event.event !== 'charge.success') return { ignored: true };
    return this.settleFromPaystack(tenantId, reference);
  }

  /**
   * Asks Paystack whether the transaction succeeded and, if so, records the
   * payment once. Safe to call repeatedly (webhook and return page).
   */
  private async settleFromPaystack(tenantId: string, reference: string) {
    const secret = await withSystemContext(this.db.pool, tenantId, (client) => this.paystackSecret(client, tenantId));
    if (!secret) throw new ConflictException('Online payment is not set up.');
    const tx = await paystackRequest<PaystackVerifyData>(secret, `/transaction/verify/${encodeURIComponent(reference)}`);
    return withSystemContext(this.db.pool, tenantId, async (client) => {
      const res = await client.query<{
        id: string;
        matter_id: string;
        fee_note_id: string;
        amount_minor: string;
        currency: string;
        status: string;
      }>(
        `SELECT id, matter_id, fee_note_id, amount_minor, currency, status FROM fee_note_paystack_attempts
          WHERE reference = $1 FOR UPDATE`,
        [reference],
      );
      const attempt = res.rows[0];
      if (!attempt) throw new NotFoundException('Payment not found.');
      if (attempt.status === 'SUCCESS') return { status: 'SUCCESS' as const, alreadyRecorded: true };
      if (tx.reference !== reference || tx.status !== 'success') {
        if (['failed', 'abandoned', 'reversed'].includes(tx.status)) {
          await client.query(`UPDATE fee_note_paystack_attempts SET status = 'FAILED', completed_at = now() WHERE id = $1`, [attempt.id]);
          return { status: 'FAILED' as const };
        }
        return { status: 'PENDING' as const };
      }
      if (tx.currency !== attempt.currency) {
        // Record it for the firm to sort out with Paystack; retrying will not change the currency.
        this.logger.error(`Paystack ${reference}: currency ${tx.currency} does not match ${attempt.currency}`);
        await client.query(`UPDATE fee_note_paystack_attempts SET status = 'FAILED', completed_at = now() WHERE id = $1`, [attempt.id]);
        await this.audit.appendEvent(client, {
          tenantId,
          matterId: attempt.matter_id,
          actorUserId: null,
          actorMode: 'SYSTEM',
          action: 'FEE_NOTE_ONLINE_PAYMENT_CURRENCY_MISMATCH',
          entityType: 'fee_note',
          entityId: attempt.fee_note_id,
          payload: { reference, paidCurrency: tx.currency, paidMinor: Number(tx.amount), expectedCurrency: attempt.currency },
        });
        return { status: 'CURRENCY_MISMATCH' as const };
      }
      const paid = Number(tx.amount);
      const note = await lockFeeNote(client, attempt.matter_id, attempt.fee_note_id);
      const pos = note.status === 'CANCELLED' ? { cashOutstandingMinor: 0 } : notePosition(note);
      const applied = Math.min(paid, pos.cashOutstandingMinor);
      if (applied > 0) {
        await applyFeeNotePayment(client, note, {
          method: 'PAYSTACK',
          amountMinor: applied,
          receivedOn: tx.paid_at ? lagosToday(new Date(Math.min(Date.parse(tx.paid_at) || Date.now(), Date.now()))) : lagosToday(),
          reference,
          recordedByUserId: null,
          paystackReference: reference,
        });
      }
      const unapplied = paid - applied;
      await client.query(
        `UPDATE fee_note_paystack_attempts SET status = 'SUCCESS', paid_minor = $1, unapplied_minor = $2, completed_at = now() WHERE id = $3`,
        [paid, unapplied, attempt.id],
      );
      await this.audit.appendEvent(client, {
        tenantId,
        matterId: attempt.matter_id,
        actorUserId: null,
        actorMode: 'SYSTEM',
        action: 'FEE_NOTE_PAID_ONLINE',
        entityType: 'fee_note',
        entityId: attempt.fee_note_id,
        payload: { reference, paidMinor: paid, appliedMinor: applied, unappliedMinor: unapplied, currency: attempt.currency },
      });
      return { status: 'SUCCESS' as const, appliedMinor: applied, unappliedMinor: unapplied, feeNoteStatus: note.status };
    });
  }
}

// ============================================================================
// HTTP
// ============================================================================

@Controller('api/v1')
export class FeeNotesController {
  constructor(private readonly notes: FeeNotesService) {}

  @Get('fee-notes')
  @RequirePermissions('fee:read')
  list(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.notes.list(user);
  }

  @Get('fee-notes/settings')
  @RequirePermissions('fee:read')
  settings(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.notes.settings(user);
  }

  @Post('fee-notes/settings')
  @RequirePermissions('fee:manage')
  saveSettings(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.notes.saveSettings(user, body);
  }

  @Post('fee-notes/settings/paystack')
  @RequirePermissions('fee:manage', 'tenant:manage_security')
  setPaystack(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.notes.setPaystackKey(user, body);
  }

  @Post('fee-notes/settings/bank-accounts')
  @HttpCode(200)
  @RequirePermissions('fee:manage', 'tenant:manage_security')
  setBankAccounts(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.notes.setBankAccounts(user, body);
  }

  @Post('matters/:matterId/fee-notes/:noteId/payment-notices/:noticeId/confirm')
  @HttpCode(200)
  @RequirePermissions('fee:manage')
  confirmNotice(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Param('noticeId', new ParseUUIDPipe()) noticeId: string,
    @Body() body: unknown,
  ) {
    return this.notes.confirmNotice(user, matterId, noteId, noticeId, body);
  }

  @Post('matters/:matterId/fee-notes/:noteId/payment-notices/:noticeId/reject')
  @HttpCode(200)
  @RequirePermissions('fee:manage')
  rejectNotice(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Param('noticeId', new ParseUUIDPipe()) noticeId: string,
    @Body() body: unknown,
  ) {
    return this.notes.rejectNotice(user, matterId, noteId, noticeId, body);
  }

  @Delete('fee-notes/settings/paystack')
  @RequirePermissions('fee:manage', 'tenant:manage_security')
  removePaystack(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.notes.removePaystackKey(user);
  }

  @Get('matters/:matterId/fee-notes')
  @RequirePermissions('fee:read')
  forMatter(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.notes.forMatter(user, matterId);
  }

  @Post('matters/:matterId/fee-notes/preview')
  @HttpCode(200)
  @RequirePermissions('fee:read')
  preview(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Body() body: unknown,
  ) {
    return this.notes.preview(user, matterId, body);
  }

  @Post('matters/:matterId/fee-notes')
  @RequirePermissions('fee:manage')
  create(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Body() body: unknown,
  ) {
    return this.notes.create(user, matterId, body);
  }

  @Get('matters/:matterId/fee-notes/:noteId')
  @RequirePermissions('fee:read')
  detail(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
  ) {
    return this.notes.detail(user, matterId, noteId);
  }

  @Post('matters/:matterId/fee-notes/:noteId/payments')
  @RequirePermissions('fee:manage')
  pay(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Body() body: unknown,
  ) {
    return this.notes.recordPayment(user, matterId, noteId, body);
  }

  @Post('matters/:matterId/fee-notes/:noteId/payments/:paymentId/reverse')
  @RequirePermissions('fee:manage')
  reversePayment(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Param('paymentId', new ParseUUIDPipe()) paymentId: string,
    @Body() body: unknown,
  ) {
    return this.notes.reversePayment(user, matterId, noteId, paymentId, body);
  }

  @Post('matters/:matterId/fee-notes/:noteId/cancel')
  @RequirePermissions('fee:manage')
  cancel(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Body() body: unknown,
  ) {
    return this.notes.cancel(user, matterId, noteId, body);
  }
}

@PortalOnly()
@Controller('api/v1/portal')
export class PortalFeeNotesController {
  constructor(private readonly notes: FeeNotesService) {}

  @Get('matters/:matterId/fee-notes')
  list(@CurrentPortalUser() user: PortalClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.notes.portalList(user, matterId);
  }

  @Get('matters/:matterId/fee-notes/:noteId')
  document(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
  ) {
    return this.notes.portalDocument(user, matterId, noteId);
  }

  @Post('matters/:matterId/fee-notes/:noteId/payment-notices')
  notice(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
    @Body() body: unknown,
  ) {
    return this.notes.portalNotice(user, matterId, noteId, body);
  }

  @Post('matters/:matterId/fee-notes/:noteId/pay')
  pay(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('noteId', new ParseUUIDPipe()) noteId: string,
  ) {
    return this.notes.portalPay(user, matterId, noteId);
  }

  @Post('matters/:matterId/paystack/verify')
  @HttpCode(200)
  verify(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Body() body: unknown,
  ) {
    return this.notes.portalVerify(user, matterId, body);
  }
}

@Controller('api/v1/webhooks')
export class PaystackWebhookController {
  constructor(private readonly notes: FeeNotesService) {}

  @Public()
  @Post('paystack')
  @HttpCode(200)
  paystack(@Req() req: Request & { rawBody?: Buffer }, @Headers('x-paystack-signature') signature?: string) {
    return this.notes.webhook(req.rawBody, signature);
  }
}

@Module({
  controllers: [FeeNotesController, PortalFeeNotesController, PaystackWebhookController],
  providers: [FeeNotesService],
})
export class FeeNotesModule {}
