import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CLIENT_MONEY_TYPE_LABELS,
  CreateClientBankAccountSchema,
  DORMANT_AFTER_DAYS,
  DecidePayoutSchema,
  IsoDateSchema,
  RECONCILE_EVERY_DAYS,
  ReconcileSchema,
  RecordReceiptSchema,
  RejectPayoutSchema,
  RequestPayoutSchema,
  ReverseEntrySchema,
  formatMinor,
  type ClientMoneyEntryType,
} from '@legalos/contracts';
import { withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CurrentWorkspaceUser,
  DbService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { lagosToday } from '../court/court.module.js';
import { applyFeeNotePayment, feeEntryOnLiveNote, lockFeeNote, notePosition } from '../fee-notes/fee-notes.ledger.js';

/**
 * Client account (trust money) ledger.
 *
 * Money held for clients is tracked per matter and per designated client bank
 * account. Receipts post straight away. Payments out, transfers to the office
 * account and refunds are requested by one person and approved by another
 * (with an MFA step-up where the firm requires it). Nothing is edited or
 * deleted; a mistake is put right with a reversal. The database itself refuses
 * any posting that would leave a matter owing money to the client account,
 * so one client's money can never pay for another's matter.
 */

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

/** Turns the database guard's refusals into clear 409s. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('CLIENT_MONEY_OVERDRAWN')) {
      throw new ConflictException(
        'CLIENT_MONEY_OVERDRAWN: there is not enough of this client’s money in that account. One client’s money cannot be used for another.',
      );
    }
    if (msg.includes('CLIENT_MONEY_IMMUTABLE')) {
      throw new ConflictException('CLIENT_MONEY_IMMUTABLE: this entry has already been decided.');
    }
    if ((err as { code?: string }).code === '23505' && msg.includes('reversal_of_id')) {
      throw new ConflictException('This entry has already been reversed.');
    }
    throw err;
  }
}

interface MatterRow {
  id: string;
  reference_code: string;
  title: string;
}

interface AccountRow {
  id: string;
  name: string;
  bank_name: string;
  account_number_last4: string;
  currency: string;
  is_active: boolean;
}

interface EntryRow {
  id: string;
  matter_id: string;
  bank_account_id: string;
  entry_type: ClientMoneyEntryType;
  direction: 'IN' | 'OUT';
  amount_minor: string;
  currency: string;
  entry_date: string;
  counterparty: string;
  bank_reference: string | null;
  purpose: string;
  fee_entry_id: string | null;
  fee_note_id: string | null;
  evidence_document_version_id: string | null;
  status: 'PENDING_APPROVAL' | 'POSTED' | 'REJECTED';
  reversal_of_id: string | null;
  requested_by_user_id: string;
  decided_by_user_id: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  share_with_client: boolean;
  created_at: Date;
}

const ENTRY_COLUMNS = `e.id, e.matter_id, e.bank_account_id, e.entry_type, e.direction, e.amount_minor, e.currency,
  to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.counterparty, e.bank_reference, e.purpose, e.fee_entry_id, e.fee_note_id,
  e.evidence_document_version_id, e.status, e.reversal_of_id, e.requested_by_user_id, e.decided_by_user_id,
  e.decided_at, e.decision_note, e.share_with_client, e.created_at`;

async function loadMatter(client: PoolClient, matterId: string): Promise<MatterRow> {
  const res = await client.query<MatterRow>('SELECT id, reference_code, title FROM matters WHERE id = $1', [matterId]);
  if (!res.rows[0]) throw new NotFoundException('Matter not found or access denied.');
  return res.rows[0];
}

async function loadAccount(client: PoolClient, accountId: string): Promise<AccountRow> {
  const res = await client.query<AccountRow>(
    'SELECT id, name, bank_name, account_number_last4, currency, is_active FROM client_bank_accounts WHERE id = $1',
    [accountId],
  );
  if (!res.rows[0]) throw new NotFoundException('Client bank account not found.');
  return res.rows[0];
}

/** Posted balance, and money already promised to pending payouts, for one matter in one account. */
async function matterPosition(client: PoolClient, matterId: string, accountId: string) {
  const res = await client.query<{ posted: string; pending_out: string }>(
    `SELECT coalesce(sum(CASE WHEN status = 'POSTED' AND direction = 'IN' THEN amount_minor
                              WHEN status = 'POSTED' AND direction = 'OUT' THEN -amount_minor ELSE 0 END), 0) AS posted,
            coalesce(sum(CASE WHEN status = 'PENDING_APPROVAL' THEN amount_minor ELSE 0 END), 0) AS pending_out
       FROM client_money_entries WHERE matter_id = $1 AND bank_account_id = $2`,
    [matterId, accountId],
  );
  const posted = Number(res.rows[0]!.posted);
  const pendingOut = Number(res.rows[0]!.pending_out);
  return { posted, pendingOut, available: posted - pendingOut };
}

function assertNotFuture(date: string) {
  if (date > lagosToday()) throw new BadRequestException('entryDate: money cannot be recorded for a future date.');
}

function directionFor(type: ClientMoneyEntryType): 'IN' | 'OUT' {
  return type === 'RECEIPT' ? 'IN' : 'OUT';
}

async function addTimeline(
  client: PoolClient,
  tenantId: string,
  matterId: string,
  eventType: string,
  summary: string,
  share: boolean,
) {
  await client.query(
    `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
     VALUES ($1,$2,$3,$4,'Your legal team',$5,$6)`,
    [tenantId, matterId, eventType, summary, share ? 'SELECTED_PARTY_ROLES' : 'INTERNAL_ONLY', share ? ['CLIENT'] : []],
  );
}

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

@Injectable()
export class ClientMoneyService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  // -------------------------------------------------------------------------
  // Firm view
  // -------------------------------------------------------------------------

  async overview(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const today = lagosToday();
      const accounts = await client.query<
        AccountRow & { balance: string; pending_out: string; last_period_end: string | null; last_difference: string | null }
      >(
        `SELECT a.id, a.name, a.bank_name, a.account_number_last4, a.currency, a.is_active,
                coalesce((SELECT sum(CASE WHEN direction = 'IN' THEN amount_minor ELSE -amount_minor END)
                            FROM client_money_entries e WHERE e.bank_account_id = a.id AND e.status = 'POSTED'), 0) AS balance,
                coalesce((SELECT sum(amount_minor) FROM client_money_entries e
                           WHERE e.bank_account_id = a.id AND e.status = 'PENDING_APPROVAL'), 0) AS pending_out,
                to_char(r.period_end, 'YYYY-MM-DD') AS last_period_end, r.difference_minor AS last_difference
           FROM client_bank_accounts a
           LEFT JOIN LATERAL (
             SELECT period_end, difference_minor FROM client_money_reconciliations
              WHERE bank_account_id = a.id ORDER BY period_end DESC, created_at DESC LIMIT 1
           ) r ON true
          ORDER BY a.is_active DESC, a.name`,
      );
      const pending = await client.query<EntryRow & { reference_code: string; title: string; requested_by_name: string }>(
        `SELECT ${ENTRY_COLUMNS}, m.reference_code, m.title, u.full_name AS requested_by_name
           FROM client_money_entries e
           JOIN matters m ON m.id = e.matter_id
           JOIN users u ON u.id = e.requested_by_user_id
          WHERE e.status = 'PENDING_APPROVAL'
          ORDER BY e.created_at`,
      );
      const balances = await client.query<{
        matter_id: string;
        reference_code: string;
        title: string;
        bank_account_id: string;
        currency: string;
        balance: string;
        last_movement: string;
      }>(
        `SELECT e.matter_id, m.reference_code, m.title, e.bank_account_id, e.currency,
                sum(CASE WHEN e.direction = 'IN' THEN e.amount_minor ELSE -e.amount_minor END) AS balance,
                to_char(max(e.entry_date), 'YYYY-MM-DD') AS last_movement
           FROM client_money_entries e JOIN matters m ON m.id = e.matter_id
          WHERE e.status = 'POSTED'
          GROUP BY e.matter_id, m.reference_code, m.title, e.bank_account_id, e.currency
         HAVING sum(CASE WHEN e.direction = 'IN' THEN e.amount_minor ELSE -e.amount_minor END) <> 0
          ORDER BY m.reference_code`,
      );
      return {
        today,
        accounts: accounts.rows.map((a) => {
          const since = a.last_period_end ? daysBetween(a.last_period_end, today) : null;
          return {
            id: a.id,
            name: a.name,
            bankName: a.bank_name,
            last4: a.account_number_last4,
            currency: a.currency,
            isActive: a.is_active,
            balanceMinor: Number(a.balance),
            pendingOutMinor: Number(a.pending_out),
            lastReconciliation: a.last_period_end
              ? { periodEnd: a.last_period_end, differenceMinor: Number(a.last_difference) }
              : null,
            reconciliationOverdue: a.is_active && (since === null ? Number(a.balance) !== 0 : since > RECONCILE_EVERY_DAYS),
          };
        }),
        pending: pending.rows.map((e) => ({
          ...this.entryView(e),
          matter: { id: e.matter_id, referenceCode: e.reference_code, title: e.title },
          requestedByName: e.requested_by_name,
          mine: e.requested_by_user_id === actor.sub,
        })),
        matterBalances: balances.rows.map((b) => {
          const idle = daysBetween(b.last_movement, today);
          return {
            matter: { id: b.matter_id, referenceCode: b.reference_code, title: b.title },
            bankAccountId: b.bank_account_id,
            currency: b.currency,
            balanceMinor: Number(b.balance),
            lastMovement: b.last_movement,
            dormant: idle >= DORMANT_AFTER_DAYS,
          };
        }),
      };
    });
  }

  async createAccount(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(CreateClientBankAccountSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const dup = await client.query(
        'SELECT 1 FROM client_bank_accounts WHERE bank_name = $1 AND account_number_last4 = $2',
        [input.bankName, input.accountNumberLast4],
      );
      if (dup.rowCount) throw new ConflictException('That client account is already set up.');
      const res = await client.query<{ id: string }>(
        `INSERT INTO client_bank_accounts (tenant_id, name, bank_name, account_number_last4, currency, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [actor.tenantId, input.name, input.bankName, input.accountNumberLast4, input.currency, actor.sub],
      );
      const id = res.rows[0]!.id;
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_ACCOUNT_OPENED',
        entityType: 'client_bank_account',
        entityId: id,
        payload: { name: input.name, bankName: input.bankName, last4: input.accountNumberLast4, currency: input.currency },
      });
      return { id };
    });
  }

  async closeAccount(actor: WorkspaceClaims, accountId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const acct = await client.query<AccountRow>(
        'SELECT id, name, bank_name, account_number_last4, currency, is_active FROM client_bank_accounts WHERE id = $1 FOR UPDATE',
        [accountId],
      );
      if (!acct.rows[0]) throw new NotFoundException('Client bank account not found.');
      if (!acct.rows[0].is_active) return { id: accountId, isActive: false };
      const pos = await client.query<{ balance: string; pending: string }>(
        `SELECT coalesce(sum(CASE WHEN status <> 'POSTED' THEN 0 WHEN direction = 'IN' THEN amount_minor ELSE -amount_minor END), 0) AS balance,
                count(*) FILTER (WHERE status = 'PENDING_APPROVAL') AS pending
           FROM client_money_entries WHERE bank_account_id = $1`,
        [accountId],
      );
      if (Number(pos.rows[0]!.balance) !== 0 || Number(pos.rows[0]!.pending) > 0) {
        throw new ConflictException('This account still holds client money or has payouts waiting. Pay them out first.');
      }
      await client.query('UPDATE client_bank_accounts SET is_active = false WHERE id = $1', [accountId]);
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_ACCOUNT_CLOSED',
        entityType: 'client_bank_account',
        entityId: accountId,
        payload: { name: acct.rows[0].name },
      });
      return { id: accountId, isActive: false };
    });
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  private async ledgerAt(client: PoolClient, accountId: string, periodEnd: string) {
    const res = await client.query<{ matter_id: string; reference_code: string; balance: string }>(
      `SELECT e.matter_id, m.reference_code,
              sum(CASE WHEN e.direction = 'IN' THEN e.amount_minor ELSE -e.amount_minor END) AS balance
         FROM client_money_entries e JOIN matters m ON m.id = e.matter_id
        WHERE e.bank_account_id = $1 AND e.status = 'POSTED' AND e.entry_date <= $2::date
        GROUP BY e.matter_id, m.reference_code
        ORDER BY m.reference_code`,
      [accountId, periodEnd],
    );
    const matters = res.rows
      .map((r) => ({ matterId: r.matter_id, referenceCode: r.reference_code, balanceMinor: Number(r.balance) }))
      .filter((r) => r.balanceMinor !== 0);
    // Payouts approved now but dated on or before the period end show up here
    // too, which is what the bank statement will show.
    return { ledgerBalanceMinor: matters.reduce((s, r) => s + r.balanceMinor, 0), matters };
  }

  async reconciliationPreview(actor: WorkspaceClaims, accountId: string, rawPeriodEnd: unknown) {
    const periodEnd = parseOrThrow(IsoDateSchema, rawPeriodEnd);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const account = await loadAccount(client, accountId);
      const ledger = await this.ledgerAt(client, accountId, periodEnd);
      const history = await client.query<{
        id: string;
        period_end: string;
        statement_balance_minor: string;
        ledger_balance_minor: string;
        difference_minor: string;
        explanation: string | null;
        full_name: string;
        created_at: Date;
      }>(
        `SELECT r.id, to_char(r.period_end, 'YYYY-MM-DD') AS period_end, r.statement_balance_minor, r.ledger_balance_minor,
                r.difference_minor, r.explanation, u.full_name, r.created_at
           FROM client_money_reconciliations r JOIN users u ON u.id = r.reconciled_by_user_id
          WHERE r.bank_account_id = $1 ORDER BY r.period_end DESC, r.created_at DESC LIMIT 24`,
        [accountId],
      );
      return {
        account: { id: account.id, name: account.name, currency: account.currency },
        periodEnd,
        ...ledger,
        history: history.rows.map((h) => ({
          id: h.id,
          periodEnd: h.period_end,
          statementBalanceMinor: Number(h.statement_balance_minor),
          ledgerBalanceMinor: Number(h.ledger_balance_minor),
          differenceMinor: Number(h.difference_minor),
          explanation: h.explanation,
          reconciledBy: h.full_name,
          at: h.created_at,
        })),
      };
    });
  }

  async reconcile(actor: WorkspaceClaims, accountId: string, raw: unknown) {
    const input = parseOrThrow(ReconcileSchema, raw);
    if (input.periodEnd > lagosToday()) throw new BadRequestException('periodEnd: cannot reconcile a future date.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const account = await loadAccount(client, accountId);
      const ledger = await this.ledgerAt(client, accountId, input.periodEnd);
      const difference = input.statementBalanceMinor - ledger.ledgerBalanceMinor;
      if (difference !== 0 && (input.explanation ?? '').length < 10) {
        throw new BadRequestException(
          `explanation: the statement differs from the ledger by ${formatMinor(difference, account.currency)}. Explain the difference (e.g. uncleared cheques, bank charges).`,
        );
      }
      const res = await client.query<{ id: string }>(
        `INSERT INTO client_money_reconciliations
           (tenant_id, bank_account_id, period_end, statement_balance_minor, ledger_balance_minor, difference_minor,
            explanation, matter_balances, reconciled_by_user_id)
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8::jsonb,$9) RETURNING id`,
        [
          actor.tenantId,
          accountId,
          input.periodEnd,
          input.statementBalanceMinor,
          ledger.ledgerBalanceMinor,
          difference,
          input.explanation ?? null,
          JSON.stringify(ledger.matters),
          actor.sub,
        ],
      );
      const id = res.rows[0]!.id;
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_ACCOUNT_RECONCILED',
        entityType: 'client_money_reconciliation',
        entityId: id,
        payload: {
          bankAccountId: accountId,
          periodEnd: input.periodEnd,
          statementBalanceMinor: input.statementBalanceMinor,
          ledgerBalanceMinor: ledger.ledgerBalanceMinor,
          differenceMinor: difference,
        },
      });
      return { id, ledgerBalanceMinor: ledger.ledgerBalanceMinor, differenceMinor: difference };
    });
  }

  // -------------------------------------------------------------------------
  // Matter ledger
  // -------------------------------------------------------------------------

  private entryView(e: EntryRow) {
    return {
      id: e.id,
      bankAccountId: e.bank_account_id,
      entryType: e.entry_type,
      direction: e.direction,
      amountMinor: Number(e.amount_minor),
      currency: e.currency,
      entryDate: e.entry_date,
      counterparty: e.counterparty,
      bankReference: e.bank_reference,
      purpose: e.purpose,
      feeEntryId: e.fee_entry_id,
      feeNoteId: e.fee_note_id,
      evidenceDocumentVersionId: e.evidence_document_version_id,
      status: e.status,
      reversalOfId: e.reversal_of_id,
      requestedByUserId: e.requested_by_user_id,
      decidedByUserId: e.decided_by_user_id,
      decidedAt: e.decided_at,
      decisionNote: e.decision_note,
      shareWithClient: e.share_with_client,
      createdAt: e.created_at,
    };
  }

  async forMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const accounts = await client.query<AccountRow>(
        'SELECT id, name, bank_name, account_number_last4, currency, is_active FROM client_bank_accounts ORDER BY is_active DESC, name',
      );
      const entries = await client.query<EntryRow & { requested_by_name: string; decided_by_name: string | null; reversed_by: string | null }>(
        `SELECT ${ENTRY_COLUMNS}, ru.full_name AS requested_by_name, du.full_name AS decided_by_name,
                (SELECT r.id FROM client_money_entries r WHERE r.reversal_of_id = e.id) AS reversed_by
           FROM client_money_entries e
           JOIN users ru ON ru.id = e.requested_by_user_id
           LEFT JOIN users du ON du.id = e.decided_by_user_id
          WHERE e.matter_id = $1
          ORDER BY e.entry_date DESC, e.created_at DESC`,
        [matterId],
      );
      const positions = [];
      for (const a of accounts.rows) {
        const p = await matterPosition(client, matterId, a.id);
        if (p.posted !== 0 || p.pendingOut !== 0 || entries.rows.some((e) => e.bank_account_id === a.id)) {
          positions.push({ bankAccountId: a.id, currency: a.currency, ...p });
        }
      }
      const fees = await client.query<{ id: string; description: string; amount_minor: string; currency: string; invoice_reference: string | null }>(
        `SELECT f.id, f.description, f.amount_minor, f.currency, f.invoice_reference
           FROM fee_entries f
          WHERE f.matter_id = $1 AND f.status = 'INVOICED'
            AND NOT EXISTS (SELECT 1 FROM client_money_entries e WHERE e.fee_entry_id = f.id AND e.status <> 'REJECTED')
            AND NOT EXISTS (SELECT 1 FROM fee_note_lines l WHERE l.fee_entry_id = f.id AND l.active)
          ORDER BY f.work_date`,
        [matterId],
      );
      const notes = await client.query<{
        id: string;
        number: string;
        currency: string;
        total_minor: string;
        wht_minor: string;
        paid_cash_minor: string;
        wht_credited_minor: string;
        pending: string;
      }>(
        `SELECT n.id, n.number, n.currency, n.total_minor, n.wht_minor, n.paid_cash_minor, n.wht_credited_minor,
                coalesce((SELECT sum(amount_minor) FROM client_money_entries e
                           WHERE e.fee_note_id = n.id AND e.status = 'PENDING_APPROVAL'), 0) AS pending
           FROM fee_notes n
          WHERE n.matter_id = $1 AND n.status IN ('ISSUED','PART_PAID')
          ORDER BY n.issue_date`,
        [matterId],
      );
      return {
        accounts: accounts.rows.map((a) => ({
          id: a.id,
          name: a.name,
          bankName: a.bank_name,
          last4: a.account_number_last4,
          currency: a.currency,
          isActive: a.is_active,
        })),
        positions,
        entries: entries.rows.map((e) => ({
          ...this.entryView(e),
          requestedByName: e.requested_by_name,
          decidedByName: e.decided_by_name,
          reversedById: e.reversed_by,
          mine: e.requested_by_user_id === actor.sub,
        })),
        openFeeNotes: notes.rows
          .map((n) => {
            const pos = notePosition({
              total_minor: n.total_minor,
              wht_minor: n.wht_minor,
              paid_cash_minor: n.paid_cash_minor,
              wht_credited_minor: n.wht_credited_minor,
            } as Parameters<typeof notePosition>[0]);
            return { id: n.id, number: n.number, currency: n.currency, dueMinor: pos.cashOutstandingMinor - Number(n.pending) };
          })
          .filter((n) => n.dueMinor > 0),
        invoicedFees: fees.rows.map((f) => ({
          id: f.id,
          description: f.description,
          amountMinor: Number(f.amount_minor),
          currency: f.currency,
          invoiceReference: f.invoice_reference,
        })),
      };
    });
  }

  private async assertEvidence(client: PoolClient, matterId: string, versionId: string | undefined) {
    if (!versionId) return null;
    const res = await client.query('SELECT 1 FROM document_versions WHERE id = $1 AND matter_id = $2', [versionId, matterId]);
    if (!res.rowCount) throw new BadRequestException('Evidence must be a document in this Matter Vault.');
    return versionId;
  }

  async recordReceipt(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(RecordReceiptSchema, raw);
    assertNotFuture(input.entryDate);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const account = await loadAccount(client, input.bankAccountId);
      if (!account.is_active) throw new ConflictException('That client account is closed.');
      const evidence = await this.assertEvidence(client, matterId, input.evidenceDocumentVersionId);
      let overCashLimit = false;
      if (input.receivedAs === 'CASH') {
        // MLPPA 2022 s.2 cash limits; cash from the same payer on this matter over 7 days counts together.
        const lim = await client.query<{ cash_limit_individual_minor: string }>(
          'SELECT cash_limit_individual_minor FROM compliance_settings WHERE tenant_id = $1',
          [actor.tenantId],
        );
        const limit = Number(lim.rows[0]?.cash_limit_individual_minor ?? 500_000_000);
        const prior = await client.query<{ total: string }>(
          `SELECT coalesce(sum(amount_minor),0)::text AS total FROM client_money_entries
            WHERE matter_id = $1 AND received_as = 'CASH' AND status = 'POSTED' AND lower(counterparty) = lower($2)
              AND entry_date BETWEEN $3::date - 6 AND $3::date`,
          [matterId, input.counterparty, input.entryDate],
        );
        overCashLimit = account.currency !== 'NGN' || Number(prior.rows[0]!.total) + input.amountMinor > limit;
        if (overCashLimit && !input.cashNote) {
          throw new BadRequestException(
            'cashNote: this cash is over the legal cash limit (MLPPA 2022 s.2), counting cash from the same payer in the last 7 days. Explain why it was accepted in cash.',
          );
        }
      }
      const res = await client.query<{ id: string }>(
        `INSERT INTO client_money_entries
           (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency, entry_date,
            counterparty, bank_reference, purpose, evidence_document_version_id, status, requested_by_user_id, share_with_client,
            received_as, cash_note)
         VALUES ($1,$2,$3,'RECEIPT','IN',$4,$5,$6::date,$7,$8,$9,$10,'POSTED',$11,$12,$13,$14) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          account.id,
          input.amountMinor,
          account.currency,
          input.entryDate,
          input.counterparty,
          input.bankReference ?? null,
          input.purpose,
          evidence,
          actor.sub,
          input.tellClient,
          input.receivedAs,
          input.receivedAs === 'CASH' ? input.cashNote ?? null : null,
        ],
      );
      const id = res.rows[0]!.id;
      const amount = formatMinor(input.amountMinor, account.currency);
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_MONEY_RECEIVED',
        entityType: 'client_money_entry',
        entityId: id,
        payload: {
          amountMinor: input.amountMinor,
          currency: account.currency,
          bankAccountId: account.id,
          from: input.counterparty,
          receivedAs: input.receivedAs,
          overCashLimit,
        },
      });
      await addTimeline(
        client,
        actor.tenantId,
        matterId,
        'CLIENT_MONEY_RECEIVED',
        `${amount} received into the client account from ${input.counterparty} (${input.purpose}).`,
        input.tellClient,
      );
      const pos = await matterPosition(client, matter.id, account.id);
      return { id, balanceMinor: pos.posted };
    });
  }

  async requestPayout(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(RequestPayoutSchema, raw);
    if ((input.feeEntryId || input.feeNoteId) && input.entryType !== 'TRANSFER_TO_OFFICE') {
      throw new BadRequestException('Only a transfer to the office account can settle a fee.');
    }
    if (input.feeEntryId && input.feeNoteId) {
      throw new BadRequestException('Link the transfer to a fee note or to a fee entry, not both.');
    }
    assertNotFuture(input.entryDate);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const account = await loadAccount(client, input.bankAccountId);
      if (!account.is_active) throw new ConflictException('That client account is closed.');
      const evidence = await this.assertEvidence(client, matterId, input.evidenceDocumentVersionId);
      if (input.feeEntryId) {
        const fee = await client.query<{ status: string; amount_minor: string; currency: string }>(
          'SELECT status, amount_minor, currency FROM fee_entries WHERE id = $1 AND matter_id = $2 FOR UPDATE',
          [input.feeEntryId, matterId],
        );
        const f = fee.rows[0];
        if (!f) throw new BadRequestException('feeEntryId: fee entry not found on this matter.');
        const onNote = await feeEntryOnLiveNote(client, input.feeEntryId);
        if (onNote) throw new ConflictException(`That fee is on fee note ${onNote}. Settle the fee note instead.`);
        if (f.status !== 'INVOICED') {
          throw new ConflictException('Fees can only be taken from client money once the client has been billed for them.');
        }
        if (f.currency !== account.currency) throw new BadRequestException('The fee is in a different currency from this account.');
        if (input.amountMinor > Number(f.amount_minor)) {
          throw new BadRequestException('amountMinor: more than the fee billed.');
        }
        const taken = await client.query(
          `SELECT 1 FROM client_money_entries WHERE fee_entry_id = $1 AND status <> 'REJECTED'`,
          [input.feeEntryId],
        );
        if (taken.rowCount) throw new ConflictException('A transfer for that fee has already been requested.');
      }
      if (input.feeNoteId) {
        const note = await lockFeeNote(client, matterId, input.feeNoteId);
        if (note.status === 'CANCELLED' || note.status === 'PAID') throw new ConflictException('That fee note is not open.');
        if (note.currency !== account.currency) throw new BadRequestException('The fee note is in a different currency from this account.');
        const pending = await client.query<{ total: string }>(
          `SELECT coalesce(sum(amount_minor), 0) AS total FROM client_money_entries
            WHERE fee_note_id = $1 AND status = 'PENDING_APPROVAL'`,
          [note.id],
        );
        const due = notePosition(note).cashOutstandingMinor - Number(pending.rows[0]!.total);
        if (input.amountMinor > due) {
          throw new BadRequestException(
            `amountMinor: only ${formatMinor(Math.max(due, 0), note.currency)} of fee note ${note.number} is still due in cash.`,
          );
        }
      }
      // Lock per matter and account so two requests cannot promise the same money.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 7177))`, [`${matterId}:${account.id}`]);
      const pos = await matterPosition(client, matterId, account.id);
      if (input.amountMinor > pos.available) {
        throw new ConflictException(
          `CLIENT_MONEY_OVERDRAWN: only ${formatMinor(Math.max(pos.available, 0), account.currency)} of this client’s money is available in that account${pos.pendingOut ? ' after payouts already waiting for approval' : ''}.`,
        );
      }
      const res = await client.query<{ id: string }>(
        `INSERT INTO client_money_entries
           (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency, entry_date,
            counterparty, bank_reference, purpose, fee_entry_id, evidence_document_version_id, status, requested_by_user_id,
            fee_note_id)
         VALUES ($1,$2,$3,$4,'OUT',$5,$6,$7::date,$8,$9,$10,$11,$12,'PENDING_APPROVAL',$13,$14) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          account.id,
          input.entryType,
          input.amountMinor,
          account.currency,
          input.entryDate,
          input.counterparty,
          input.bankReference ?? null,
          input.purpose,
          input.feeEntryId ?? null,
          evidence,
          actor.sub,
          input.feeNoteId ?? null,
        ],
      );
      const id = res.rows[0]!.id;
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_MONEY_PAYOUT_REQUESTED',
        entityType: 'client_money_entry',
        entityId: id,
        payload: {
          entryType: input.entryType,
          amountMinor: input.amountMinor,
          currency: account.currency,
          to: input.counterparty,
          feeEntryId: input.feeEntryId ?? null,
          feeNoteId: input.feeNoteId ?? null,
        },
      });
      return { id, status: 'PENDING_APPROVAL' as const };
    });
  }

  private async lockPending(client: PoolClient, matterId: string, entryId: string): Promise<EntryRow> {
    const res = await client.query<EntryRow>(
      `SELECT ${ENTRY_COLUMNS} FROM client_money_entries e WHERE e.id = $1 AND e.matter_id = $2 FOR UPDATE`,
      [entryId, matterId],
    );
    const e = res.rows[0];
    if (!e) throw new NotFoundException('Entry not found.');
    if (e.status !== 'PENDING_APPROVAL') throw new ConflictException('This payout has already been decided.');
    return e;
  }

  async approve(actor: WorkspaceClaims, matterId: string, entryId: string, raw: unknown) {
    const input = parseOrThrow(DecidePayoutSchema, raw);
    return guarded(() =>
      withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
        await loadMatter(client, matterId);
        const e = await this.lockPending(client, matterId, entryId);
        if (e.requested_by_user_id === actor.sub) {
          throw new ConflictException('FOUR_EYES: someone other than the person who asked for this payout must approve it.');
        }
        await client.query(
          `UPDATE client_money_entries
              SET status = 'POSTED', decided_by_user_id = $1, decided_at = now(), decision_note = $2,
                  bank_reference = coalesce($3, bank_reference)
            WHERE id = $4`,
          [actor.sub, input.note ?? null, input.bankReference ?? null, entryId],
        );
        if (e.fee_entry_id) {
          await client.query(
            `UPDATE fee_entries SET status = 'PAID', status_note = 'Paid from client account',
                    status_changed_by_user_id = $1, status_changed_at = now()
              WHERE id = $2 AND status = 'INVOICED'`,
            [actor.sub, e.fee_entry_id],
          );
        }
        if (e.fee_note_id) {
          const note = await lockFeeNote(client, matterId, e.fee_note_id);
          await applyFeeNotePayment(client, note, {
            method: 'CLIENT_ACCOUNT',
            amountMinor: Number(e.amount_minor),
            receivedOn: lagosToday(),
            reference: input.bankReference ?? e.bank_reference ?? 'Client account transfer',
            recordedByUserId: actor.sub,
            clientMoneyEntryId: e.id,
          });
        }
        const amount = Number(e.amount_minor);
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CLIENT_MONEY_PAYOUT_APPROVED',
          entityType: 'client_money_entry',
          entityId: entryId,
          payload: { entryType: e.entry_type, amountMinor: amount, currency: e.currency, requestedBy: e.requested_by_user_id },
        });
        const verb: Record<string, string> = {
          PAYMENT: `paid from the client account to ${e.counterparty}`,
          TRANSFER_TO_OFFICE: 'transferred from the client account for our billed fees',
          REFUND: `refunded to ${e.counterparty}`,
        };
        await addTimeline(
          client,
          actor.tenantId,
          matterId,
          'CLIENT_MONEY_PAID_OUT',
          `${formatMinor(amount, e.currency)} ${verb[e.entry_type] ?? 'paid out'} (${e.purpose}).`,
          input.tellClient,
        );
        const pos = await matterPosition(client, matterId, e.bank_account_id);
        return { id: entryId, status: 'POSTED' as const, balanceMinor: pos.posted };
      }),
    );
  }

  async reject(actor: WorkspaceClaims, matterId: string, entryId: string, raw: unknown) {
    const input = parseOrThrow(RejectPayoutSchema, raw);
    return guarded(() =>
      withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
        await loadMatter(client, matterId);
        const e = await this.lockPending(client, matterId, entryId);
        await client.query(
          `UPDATE client_money_entries
              SET status = 'REJECTED', decided_by_user_id = $1, decided_at = now(), decision_note = $2
            WHERE id = $3`,
          [actor.sub, input.note, entryId],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CLIENT_MONEY_PAYOUT_REJECTED',
          entityType: 'client_money_entry',
          entityId: entryId,
          payload: { amountMinor: Number(e.amount_minor), currency: e.currency, note: input.note },
        });
        return { id: entryId, status: 'REJECTED' as const };
      }),
    );
  }

  async reverse(actor: WorkspaceClaims, matterId: string, entryId: string, raw: unknown) {
    const input = parseOrThrow(ReverseEntrySchema, raw);
    assertNotFuture(input.entryDate);
    return guarded(() =>
      withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
        await loadMatter(client, matterId);
        const res = await client.query<EntryRow>(
          `SELECT ${ENTRY_COLUMNS} FROM client_money_entries e WHERE e.id = $1 AND e.matter_id = $2 FOR UPDATE`,
          [entryId, matterId],
        );
        const e = res.rows[0];
        if (!e) throw new NotFoundException('Entry not found.');
        if (e.status !== 'POSTED') throw new ConflictException('Only a posted entry can be reversed. Reject a pending payout instead.');
        if (e.entry_type === 'REVERSAL') throw new ConflictException('A reversal cannot itself be reversed. Record a fresh entry.');
        if (e.fee_entry_id || e.fee_note_id) {
          // Paid fees are final in the fee ledger. Money going back is a new receipt.
          throw new ConflictException(
            'FEE_SETTLED: this transfer paid a billed fee, which is now final. If the money goes back to the client account, record it as money received from the office account.',
          );
        }
        if (input.entryDate < e.entry_date) throw new BadRequestException('entryDate: a reversal cannot be dated before the entry it reverses.');
        const direction = e.direction === 'IN' ? 'OUT' : 'IN';
        const ins = await client.query<{ id: string }>(
          `INSERT INTO client_money_entries
             (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency, entry_date,
              counterparty, purpose, status, reversal_of_id, requested_by_user_id, decision_note, share_with_client)
           VALUES ($1,$2,$3,'REVERSAL',$4,$5,$6,$7::date,$8,$9,'POSTED',$10,$11,$12,$13) RETURNING id`,
          [
            actor.tenantId,
            matterId,
            e.bank_account_id,
            direction,
            e.amount_minor,
            e.currency,
            input.entryDate,
            e.counterparty,
            `Reversal of ${CLIENT_MONEY_TYPE_LABELS[e.entry_type].toLowerCase()} on ${e.entry_date}`,
            e.id,
            actor.sub,
            input.reason,
            e.share_with_client,
          ],
        );
        const id = ins.rows[0]!.id;
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CLIENT_MONEY_REVERSED',
          entityType: 'client_money_entry',
          entityId: id,
          payload: { reverses: e.id, amountMinor: Number(e.amount_minor), currency: e.currency, reason: input.reason },
        });
        const pos = await matterPosition(client, matterId, e.bank_account_id);
        return { id, balanceMinor: pos.posted };
      }),
    );
  }
}

// ============================================================================
// HTTP
// ============================================================================

@Controller('api/v1')
export class ClientMoneyController {
  constructor(private readonly money: ClientMoneyService) {}

  @Get('client-money')
  @RequirePermissions('client_money:read')
  overview(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.money.overview(user);
  }

  @Post('client-money/accounts')
  @RequirePermissions('client_money:reconcile')
  createAccount(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.money.createAccount(user, body);
  }

  @Post('client-money/accounts/:accountId/close')
  @RequirePermissions('client_money:reconcile')
  closeAccount(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('accountId', new ParseUUIDPipe()) accountId: string,
  ) {
    return this.money.closeAccount(user, accountId);
  }

  @Get('client-money/accounts/:accountId/reconciliation')
  @RequirePermissions('client_money:reconcile')
  preview(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('accountId', new ParseUUIDPipe()) accountId: string,
    @Query('periodEnd') periodEnd: string,
  ) {
    return this.money.reconciliationPreview(user, accountId, periodEnd);
  }

  @Post('client-money/accounts/:accountId/reconciliations')
  @RequirePermissions('client_money:reconcile')
  reconcile(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('accountId', new ParseUUIDPipe()) accountId: string,
    @Body() body: unknown,
  ) {
    return this.money.reconcile(user, accountId, body);
  }

  @Get('matters/:matterId/client-money')
  @RequirePermissions('client_money:read')
  forMatter(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.money.forMatter(user, matterId);
  }

  @Post('matters/:matterId/client-money/receipts')
  @RequirePermissions('client_money:record')
  receipt(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Body() body: unknown,
  ) {
    return this.money.recordReceipt(user, matterId, body);
  }

  @Post('matters/:matterId/client-money/payouts')
  @RequirePermissions('client_money:record')
  payout(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Body() body: unknown,
  ) {
    return this.money.requestPayout(user, matterId, body);
  }

  @Post('matters/:matterId/client-money/entries/:entryId/approve')
  @RequirePermissions('client_money:approve')
  approve(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entryId', new ParseUUIDPipe()) entryId: string,
    @Body() body: unknown,
  ) {
    return this.money.approve(user, matterId, entryId, body);
  }

  @Post('matters/:matterId/client-money/entries/:entryId/reject')
  @RequirePermissions('client_money:approve')
  reject(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entryId', new ParseUUIDPipe()) entryId: string,
    @Body() body: unknown,
  ) {
    return this.money.reject(user, matterId, entryId, body);
  }

  @Post('matters/:matterId/client-money/entries/:entryId/reverse')
  @RequirePermissions('client_money:approve')
  reverse(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entryId', new ParseUUIDPipe()) entryId: string,
    @Body() body: unknown,
  ) {
    return this.money.reverse(user, matterId, entryId, body);
  }
}

@Module({
  controllers: [ClientMoneyController],
  providers: [ClientMoneyService],
})
export class ClientMoneyModule {}
