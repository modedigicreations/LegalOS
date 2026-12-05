import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  CancelObligationSchema,
  CreateObligationSchema,
  FEE_STATUS_TRANSITIONS,
  FulfilObligationSchema,
  ListObligationsQuerySchema,
  RecordFeeEntrySchema,
  UpdateContactPhoneSchema,
  UpdateFeeStatusSchema,
  UpdateObligationSchema,
  computeTimeFeeMinor,
  type FeeStatus,
  type ReminderChannel,
} from '@legalos/contracts';
import { withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CurrentWorkspaceUser,
  DbService,
  InfrastructureService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { cancelPendingReminders, scheduleObligationReminders } from './reminder-schedule.js';

const DAY_MS = 86_400_000;

interface MatterRow {
  id: string;
  reference_code: string;
  currency: string;
  is_restricted: boolean;
  created_by_user_id: string;
}

interface ObligationRow {
  id: string;
  tenant_id: string;
  matter_id: string;
  title: string;
  description: string | null;
  obligation_type: string;
  due_date: Date;
  status: 'ACTIVE' | 'FULFILLED' | 'OVERDUE' | 'CANCELLED';
  reminder_channels: ReminderChannel[];
  reminder_offsets_days: number[];
  responsible_user_id: string | null;
  created_by_user_id: string;
}

function parseOrThrow<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { flatten(): unknown } } }, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
  return parsed.data;
}

async function loadMatter(client: PoolClient, matterId: string): Promise<MatterRow> {
  // RLS: returns nothing unless the caller can access the matter.
  const res = await client.query<MatterRow>(
    'SELECT id, reference_code, currency, is_restricted, created_by_user_id FROM matters WHERE id = $1',
    [matterId],
  );
  if (!res.rows[0]) throw new NotFoundException('Matter not found or access denied.');
  return res.rows[0];
}

async function assertEvidenceInMatter(
  client: PoolClient,
  matterId: string,
  versionId: string | undefined,
): Promise<string | null> {
  if (!versionId) return null;
  const res = await client.query<{ sha256_hex: string }>(
    'SELECT sha256_hex FROM document_versions WHERE id = $1 AND matter_id = $2',
    [versionId, matterId],
  );
  if (!res.rows[0]) {
    throw new BadRequestException('Evidence document version must exist in this Matter Vault.');
  }
  return res.rows[0].sha256_hex;
}

// ============================================================================
// OBLIGATIONS
// ============================================================================

@Injectable()
export class ObligationsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  /** The person reminded must be an active member who can see the matter. */
  private async assertEligibleResponsible(
    client: PoolClient,
    actor: WorkspaceClaims,
    matter: MatterRow,
    userId: string,
  ): Promise<void> {
    const member = await client.query<{ staff_role: string }>(
      'SELECT staff_role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2 AND is_active = true',
      [actor.tenantId, userId],
    );
    const role = member.rows[0]?.staff_role;
    if (!role) {
      throw new BadRequestException('Responsible user must be an active member of this workspace.');
    }
    const walled = await client.query(
      'SELECT 1 FROM matter_ethical_walls WHERE matter_id = $1 AND excluded_user_id = $2',
      [matter.id, userId],
    );
    if (walled.rows.length > 0) {
      throw new BadRequestException('Responsible user is behind an ethical wall on this matter.');
    }
    if (matter.is_restricted && role !== 'MANAGING_PARTNER' && matter.created_by_user_id !== userId) {
      const team = await client.query(
        'SELECT 1 FROM matter_team_members WHERE matter_id = $1 AND user_id = $2',
        [matter.id, userId],
      );
      if (team.rows.length === 0) {
        throw new BadRequestException('Responsible user is not on this restricted matter team.');
      }
    }
  }

  private async lockObligation(
    client: PoolClient,
    matterId: string,
    obligationId: string,
  ): Promise<ObligationRow> {
    const res = await client.query<ObligationRow>(
      'SELECT * FROM obligations WHERE id = $1 AND matter_id = $2 FOR UPDATE',
      [obligationId, matterId],
    );
    if (!res.rows[0]) throw new NotFoundException('Obligation not found.');
    return res.rows[0];
  }

  async createObligation(actor: WorkspaceClaims, matterId: string, rawBody: unknown) {
    const input = parseOrThrow(CreateObligationSchema, rawBody);
    const dueDate = new Date(input.dueDateIso);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await loadMatter(client, matterId);
        const responsible = input.responsibleUserId ?? actor.sub;
        await this.assertEligibleResponsible(client, actor, matter, responsible);
        const evidenceSha = await assertEvidenceInMatter(client, matterId, input.evidenceDocumentVersionId);

        const obRes = await client.query<{ id: string; status: string }>(
          `INSERT INTO obligations (
             tenant_id, matter_id, title, description, obligation_type, due_date,
             status, reminder_channels, reminder_offsets_days, responsible_user_id,
             evidence_document_version_id, verified_human_origin, created_by_user_id
           ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9,$10,$11,true,$12)
           RETURNING id, status`,
          [
            actor.tenantId,
            matterId,
            input.title,
            input.description ?? null,
            input.obligationType,
            dueDate.toISOString(),
            dueDate.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
            input.reminderChannels,
            input.reminderOffsetsDays,
            responsible,
            input.evidenceDocumentVersionId ?? null,
            actor.sub,
          ],
        );
        const obligationId = obRes.rows[0]!.id;
        const reminders = await scheduleObligationReminders(client, {
          tenantId: actor.tenantId,
          matterId,
          matterReference: matter.reference_code,
          obligationId,
          title: input.title,
          dueDate,
          channels: input.reminderChannels,
          offsetsDays: input.reminderOffsetsDays,
          recipientUserId: responsible,
        });

        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label)
           VALUES ($1,$2,'OBLIGATION_CREATED',$3,$4)`,
          [actor.tenantId, matterId, `Obligation "${input.title}" set for ${dueDate.toISOString().slice(0, 10)}.`, actor.email],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'OBLIGATION_CREATED',
          entityType: 'obligation',
          entityId: obligationId,
          evidenceSha256: evidenceSha,
          payload: {
            title: input.title,
            obligationType: input.obligationType,
            dueDate: dueDate.toISOString(),
            responsibleUserId: responsible,
            reminderChannels: input.reminderChannels,
            reminderOffsetsDays: input.reminderOffsetsDays,
          },
        });
        return {
          obligationId,
          status: obRes.rows[0]!.status,
          remindersQueued: reminders.queued,
          remindersSkippedNoAddress: reminders.skippedNoAddress,
        };
      },
    );
  }

  async updateObligation(
    actor: WorkspaceClaims,
    matterId: string,
    obligationId: string,
    rawBody: unknown,
  ) {
    const input = parseOrThrow(UpdateObligationSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await loadMatter(client, matterId);
        const ob = await this.lockObligation(client, matterId, obligationId);
        if (ob.status === 'FULFILLED' || ob.status === 'CANCELLED') {
          throw new ConflictException(`OBLIGATION_CLOSED: ${ob.status} obligations cannot be edited.`);
        }
        const responsible = input.responsibleUserId ?? ob.responsible_user_id ?? ob.created_by_user_id;
        if (input.responsibleUserId) {
          await this.assertEligibleResponsible(client, actor, matter, input.responsibleUserId);
        }
        const dueDate = input.dueDateIso ? new Date(input.dueDateIso) : new Date(ob.due_date);
        const status = dueDate.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE';
        const title = input.title ?? ob.title;
        const channels = input.reminderChannels ?? ob.reminder_channels;
        const offsets = input.reminderOffsetsDays ?? ob.reminder_offsets_days;

        await client.query(
          `UPDATE obligations
              SET title = $1, description = $2, due_date = $3::timestamptz, status = $4,
                  reminder_channels = $5, reminder_offsets_days = $6,
                  responsible_user_id = $7, updated_at = now()
            WHERE id = $8`,
          [
            title,
            input.description ?? ob.description,
            dueDate.toISOString(),
            status,
            channels,
            offsets,
            responsible,
            obligationId,
          ],
        );
        const reminders = await scheduleObligationReminders(client, {
          tenantId: actor.tenantId,
          matterId,
          matterReference: matter.reference_code,
          obligationId,
          title,
          dueDate,
          channels,
          offsetsDays: offsets,
          recipientUserId: responsible,
        });
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'OBLIGATION_UPDATED',
          entityType: 'obligation',
          entityId: obligationId,
          payload: {
            changed: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
            previousDueDate: new Date(ob.due_date).toISOString(),
            dueDate: dueDate.toISOString(),
            status,
          },
        });
        return { obligationId, status, remindersQueued: reminders.queued };
      },
    );
  }

  async fulfilObligation(
    actor: WorkspaceClaims,
    matterId: string,
    obligationId: string,
    rawBody: unknown,
  ) {
    const input = parseOrThrow(FulfilObligationSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await loadMatter(client, matterId);
        const ob = await this.lockObligation(client, matterId, obligationId);
        if (ob.status === 'FULFILLED' || ob.status === 'CANCELLED') {
          throw new ConflictException(`OBLIGATION_CLOSED: obligation is already ${ob.status}.`);
        }
        const evidenceSha = await assertEvidenceInMatter(client, matterId, input.evidenceDocumentVersionId);
        await client.query(
          `UPDATE obligations
              SET status = 'FULFILLED', fulfilled_at = now(), fulfilled_by_user_id = $1,
                  fulfilment_evidence_version_id = $2, status_note = $3, updated_at = now()
            WHERE id = $4`,
          [actor.sub, input.evidenceDocumentVersionId ?? null, input.note ?? null, obligationId],
        );
        const cancelled = await cancelPendingReminders(client, obligationId, 'OBLIGATION_FULFILLED');
        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label)
           VALUES ($1,$2,'OBLIGATION_FULFILLED',$3,$4)`,
          [actor.tenantId, matterId, `Obligation "${ob.title}" marked fulfilled.`, actor.email],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'OBLIGATION_FULFILLED',
          entityType: 'obligation',
          entityId: obligationId,
          evidenceSha256: evidenceSha,
          payload: { previousStatus: ob.status, note: input.note ?? null },
        });
        return { obligationId, status: 'FULFILLED', remindersCancelled: cancelled };
      },
    );
  }

  async cancelObligation(
    actor: WorkspaceClaims,
    matterId: string,
    obligationId: string,
    rawBody: unknown,
  ) {
    const input = parseOrThrow(CancelObligationSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await loadMatter(client, matterId);
        const ob = await this.lockObligation(client, matterId, obligationId);
        if (ob.status === 'FULFILLED' || ob.status === 'CANCELLED') {
          throw new ConflictException(`OBLIGATION_CLOSED: obligation is already ${ob.status}.`);
        }
        await client.query(
          `UPDATE obligations SET status = 'CANCELLED', status_note = $1, updated_at = now() WHERE id = $2`,
          [input.reason, obligationId],
        );
        const cancelled = await cancelPendingReminders(client, obligationId, 'OBLIGATION_CANCELLED');
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'OBLIGATION_CANCELLED',
          entityType: 'obligation',
          entityId: obligationId,
          payload: { previousStatus: ob.status, reason: input.reason },
        });
        return { obligationId, status: 'CANCELLED', remindersCancelled: cancelled };
      },
    );
  }

  /** Firm-wide deadline register; RLS limits it to matters the caller can see. */
  async listObligations(actor: WorkspaceClaims, rawQuery: unknown) {
    const q = parseOrThrow(ListObligationsQuerySchema, rawQuery ?? {});
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query<{
          id: string;
          matter_id: string;
          matter_reference: string;
          matter_title: string;
          module: string;
          title: string;
          obligation_type: string;
          due_date: Date;
          status: string;
          responsible_user_id: string | null;
          responsible_name: string | null;
          reminder_channels: string[];
          source_ai_extraction_id: string | null;
        }>(
          `SELECT o.id, o.matter_id, m.reference_code AS matter_reference, m.title AS matter_title,
                  m.module, o.title, o.obligation_type, o.due_date, o.status,
                  o.responsible_user_id, u.full_name AS responsible_name,
                  o.reminder_channels, o.source_ai_extraction_id
             FROM obligations o
             JOIN matters m ON m.id = o.matter_id
             LEFT JOIN users u ON u.id = COALESCE(o.responsible_user_id, o.created_by_user_id)
            WHERE ($1::text IS NULL OR o.status = $1)
              AND ($2::uuid IS NULL OR o.matter_id = $2)
              AND ($3::int IS NULL OR o.due_date <= now() + make_interval(days => $3))
            ORDER BY o.due_date ASC
            LIMIT 500`,
          [q.status ?? null, q.matterId ?? null, q.dueWithinDays ?? null],
        );
        const now = Date.now();
        return {
          obligations: res.rows.map((r) => ({
            id: r.id,
            matterId: r.matter_id,
            matterReference: r.matter_reference,
            matterTitle: r.matter_title,
            module: r.module,
            title: r.title,
            obligationType: r.obligation_type,
            dueDate: new Date(r.due_date).toISOString(),
            daysRemaining: Math.ceil((new Date(r.due_date).getTime() - now) / DAY_MS),
            status: r.status,
            responsibleUserId: r.responsible_user_id,
            responsibleName: r.responsible_name,
            reminderChannels: r.reminder_channels,
            fromAiExtraction: r.source_ai_extraction_id !== null,
          })),
        };
      },
    );
  }

  async listReminders(actor: WorkspaceClaims, matterId: string, obligationId: string) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await loadMatter(client, matterId);
        const res = await client.query(
          `SELECT id, channel, kind, offset_days, recipient_user_id, scheduled_for, status,
                  attempts, last_error, sent_at
             FROM reminder_outbox
            WHERE obligation_id = $1 AND matter_id = $2
            ORDER BY scheduled_for ASC, channel ASC`,
          [obligationId, matterId],
        );
        return { reminders: res.rows };
      },
    );
  }

  async updateContactPhone(actor: WorkspaceClaims, rawBody: unknown) {
    const input = parseOrThrow(UpdateContactPhoneSchema, rawBody);
    await this.db.pool.query('UPDATE users SET phone_e164 = $1 WHERE id = $2', [
      input.phoneE164,
      actor.sub,
    ]);
    return { phoneE164: input.phoneE164 };
  }
}

// ============================================================================
// REMINDER WORKER
// ============================================================================

const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [5, 15, 60, 360];

export interface ReminderSweepResult {
  markedOverdue: number;
  claimed: number;
  sent: number;
  retrying: number;
  failed: number;
}

/**
 * Flips past-due obligations to OVERDUE and delivers due reminders from the
 * outbox. Safe to run on several instances at once (rows are claimed with
 * SKIP LOCKED and leased). Interval: REMINDER_SWEEP_INTERVAL_MS (default 60s,
 * 0 disables the timer; runOnce can still be called).
 */
@Injectable()
export class ReminderEngineService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ReminderEngine');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: DbService,
    private readonly infra: InfrastructureService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(process.env.REMINDER_SWEEP_INTERVAL_MS ?? 60_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err: unknown) =>
        this.logger.error(`Reminder sweep failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(now: Date = new Date()): Promise<ReminderSweepResult> {
    const result: ReminderSweepResult = { markedOverdue: 0, claimed: 0, sent: 0, retrying: 0, failed: 0 };
    if (this.running) return result;
    this.running = true;
    try {
      const overdue = await this.db.pool.query<{ n: number }>(
        'SELECT legalos_mark_overdue_obligations($1) AS n',
        [now.toISOString()],
      );
      result.markedOverdue = Number(overdue.rows[0]?.n ?? 0);

      for (let batch = 0; batch < 20; batch += 1) {
        const claimed = await this.db.pool.query<{
          id: string;
          channel: ReminderChannel;
          recipient_address: string;
          subject: string;
          body: string;
          attempts: number;
          dedupe_key: string;
        }>('SELECT * FROM legalos_claim_due_reminders($1, $2, $3)', [now.toISOString(), 50, 300]);
        if (claimed.rows.length === 0) break;
        result.claimed += claimed.rows.length;

        for (const row of claimed.rows) {
          let ok = false;
          let providerId: string | null = null;
          let error: string | null = null;
          try {
            const sent = await this.infra.notifications.dispatch({
              channel: row.channel,
              to: row.recipient_address,
              subject: row.subject,
              body: row.body,
              idempotencyKey: row.dedupe_key,
            });
            ok = true;
            providerId = sent.providerMessageId;
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }
          const backoff = BACKOFF_MINUTES[Math.min(row.attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60;
          const retryAt = new Date(now.getTime() + backoff * 60_000);
          const done = await this.db.pool.query<{ status: string | null }>(
            'SELECT legalos_complete_reminder($1, $2, $3, $4, $5, $6) AS status',
            [row.id, ok, providerId, error, MAX_ATTEMPTS, retryAt.toISOString()],
          );
          const status = done.rows[0]?.status;
          if (status === 'SENT') result.sent += 1;
          else if (status === 'FAILED') result.failed += 1;
          else if (status === 'PENDING') result.retrying += 1;
        }
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}

// ============================================================================
// FEES
// ============================================================================

@Injectable()
export class FeesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  async recordFee(actor: WorkspaceClaims, matterId: string, rawBody: unknown) {
    const input = parseOrThrow(RecordFeeEntrySchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await loadMatter(client, matterId);
        let minutes: number | null = null;
        let rate: number | null = null;
        let amount: number;
        let receiptId: string | null = null;
        if (input.entryType === 'TIME') {
          minutes = input.minutes;
          rate = input.hourlyRateMinor;
          amount = computeTimeFeeMinor(input.minutes, input.hourlyRateMinor);
        } else {
          amount = input.amountMinor;
          if (input.entryType === 'DISBURSEMENT' && input.receiptDocumentVersionId) {
            await assertEvidenceInMatter(client, matterId, input.receiptDocumentVersionId);
            receiptId = input.receiptDocumentVersionId;
          }
        }
        const res = await client.query<{ id: string }>(
          `INSERT INTO fee_entries (
             tenant_id, matter_id, entry_type, description, work_date, minutes,
             hourly_rate_minor, amount_minor, currency, billable,
             receipt_document_version_id, recorded_by_user_id
           ) VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12)
           RETURNING id`,
          [
            actor.tenantId,
            matterId,
            input.entryType,
            input.description,
            input.workDate,
            minutes,
            rate,
            amount,
            matter.currency,
            input.billable,
            receiptId,
            actor.sub,
          ],
        );
        const feeId = res.rows[0]!.id;
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'FEE_RECORDED',
          entityType: 'fee_entry',
          entityId: feeId,
          payload: {
            entryType: input.entryType,
            amountMinor: amount,
            currency: matter.currency,
            billable: input.billable,
          },
        });
        return {
          feeEntryId: feeId,
          entryType: input.entryType,
          amountMinor: amount,
          currency: matter.currency,
          status: 'UNBILLED' as const,
        };
      },
    );
  }

  async listFees(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await loadMatter(client, matterId);
        const res = await client.query<{
          id: string;
          entry_type: string;
          description: string;
          work_date: Date;
          minutes: number | null;
          hourly_rate_minor: string | null;
          amount_minor: string;
          currency: string;
          billable: boolean;
          status: FeeStatus;
          invoice_reference: string | null;
          status_note: string | null;
          recorded_by_user_id: string;
          recorded_by_name: string;
          created_at: Date;
        }>(
          `SELECT f.*, u.full_name AS recorded_by_name
             FROM fee_entries f JOIN users u ON u.id = f.recorded_by_user_id
            WHERE f.matter_id = $1
            ORDER BY f.work_date DESC, f.created_at DESC`,
          [matterId],
        );
        const totals = {
          UNBILLED: 0,
          INVOICED: 0,
          PAID: 0,
          WRITTEN_OFF: 0,
          nonBillable: 0,
          billableMinutes: 0,
          outstandingMinor: 0,
        };
        const entries = res.rows.map((r) => {
          const amount = Number(r.amount_minor);
          if (!r.billable) totals.nonBillable += amount;
          else {
            totals[r.status] += amount;
            if (r.minutes && r.status !== 'WRITTEN_OFF') totals.billableMinutes += r.minutes;
          }
          return {
            id: r.id,
            entryType: r.entry_type,
            description: r.description,
            workDate: new Date(r.work_date).toISOString().slice(0, 10),
            minutes: r.minutes,
            hourlyRateMinor: r.hourly_rate_minor === null ? null : Number(r.hourly_rate_minor),
            amountMinor: amount,
            currency: r.currency,
            billable: r.billable,
            status: r.status,
            invoiceReference: r.invoice_reference,
            statusNote: r.status_note,
            recordedBy: { userId: r.recorded_by_user_id, name: r.recorded_by_name },
            createdAt: new Date(r.created_at).toISOString(),
          };
        });
        totals.outstandingMinor = totals.UNBILLED + totals.INVOICED;
        return { matterId, currency: matter.currency, totals, entries };
      },
    );
  }

  async updateFeeStatus(
    actor: WorkspaceClaims,
    matterId: string,
    feeId: string,
    rawBody: unknown,
  ) {
    const input = parseOrThrow(UpdateFeeStatusSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await loadMatter(client, matterId);
        const res = await client.query<{ status: FeeStatus; invoice_reference: string | null; amount_minor: string }>(
          'SELECT status, invoice_reference, amount_minor FROM fee_entries WHERE id = $1 AND matter_id = $2 FOR UPDATE',
          [feeId, matterId],
        );
        const fee = res.rows[0];
        if (!fee) throw new NotFoundException('Fee entry not found.');
        if (!FEE_STATUS_TRANSITIONS[fee.status].includes(input.status)) {
          throw new ConflictException(
            `FEE_STATUS_TRANSITION_INVALID: cannot move a ${fee.status} entry to ${input.status}.`,
          );
        }
        if (input.status === 'INVOICED' && !input.invoiceReference) {
          throw new BadRequestException('invoiceReference is required when marking an entry invoiced.');
        }
        if ((input.status === 'WRITTEN_OFF' || input.status === 'UNBILLED') && !input.note) {
          throw new BadRequestException(`A note explaining the change is required for ${input.status}.`);
        }
        const invoiceRef =
          input.status === 'INVOICED'
            ? input.invoiceReference!
            : input.status === 'UNBILLED'
              ? null
              : fee.invoice_reference;
        await client.query(
          `UPDATE fee_entries
              SET status = $1, invoice_reference = $2, status_note = $3,
                  status_changed_by_user_id = $4, status_changed_at = now()
            WHERE id = $5`,
          [input.status, invoiceRef, input.note ?? null, actor.sub, feeId],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'FEE_STATUS_CHANGED',
          entityType: 'fee_entry',
          entityId: feeId,
          payload: {
            from: fee.status,
            to: input.status,
            invoiceReference: invoiceRef,
            amountMinor: Number(fee.amount_minor),
            note: input.note ?? null,
          },
        });
        return { feeEntryId: feeId, status: input.status, invoiceReference: invoiceRef };
      },
    );
  }
}

// ============================================================================
// HTTP
// ============================================================================

@Controller('api/v1')
export class ObligationsController {
  constructor(
    private readonly obligations: ObligationsService,
    private readonly fees: FeesService,
  ) {}

  @RequirePermissions('matter:read')
  @Get('obligations')
  register(@CurrentWorkspaceUser() user: WorkspaceClaims, @Query() query: unknown) {
    return this.obligations.listObligations(user, query);
  }

  @RequirePermissions('matter:read')
  @Get('matters/:matterId/obligations')
  listForMatter(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.obligations.listObligations(user, { ...(query ?? {}), matterId });
  }

  @RequirePermissions('obligation:manage')
  @Post('matters/:matterId/obligations')
  create(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.obligations.createObligation(user, matterId, body);
  }

  @RequirePermissions('obligation:manage')
  @Patch('matters/:matterId/obligations/:obligationId')
  update(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('obligationId', ParseUUIDPipe) obligationId: string,
    @Body() body: unknown,
  ) {
    return this.obligations.updateObligation(user, matterId, obligationId, body);
  }

  @RequirePermissions('obligation:manage')
  @Post('matters/:matterId/obligations/:obligationId/fulfil')
  fulfil(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('obligationId', ParseUUIDPipe) obligationId: string,
    @Body() body: unknown,
  ) {
    return this.obligations.fulfilObligation(user, matterId, obligationId, body);
  }

  @RequirePermissions('obligation:manage')
  @Post('matters/:matterId/obligations/:obligationId/cancel')
  cancel(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('obligationId', ParseUUIDPipe) obligationId: string,
    @Body() body: unknown,
  ) {
    return this.obligations.cancelObligation(user, matterId, obligationId, body);
  }

  @RequirePermissions('obligation:manage')
  @Get('matters/:matterId/obligations/:obligationId/reminders')
  reminders(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('obligationId', ParseUUIDPipe) obligationId: string,
  ) {
    return this.obligations.listReminders(user, matterId, obligationId);
  }

  @Patch('auth/profile/phone')
  updatePhone(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.obligations.updateContactPhone(user, body);
  }

  @RequirePermissions('fee:record')
  @Post('matters/:matterId/fees')
  recordFee(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.fees.recordFee(user, matterId, body);
  }

  @RequirePermissions('fee:read')
  @Get('matters/:matterId/fees')
  listFees(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
  ) {
    return this.fees.listFees(user, matterId);
  }

  @RequirePermissions('fee:manage')
  @Patch('matters/:matterId/fees/:feeId/status')
  updateFeeStatus(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('feeId', ParseUUIDPipe) feeId: string,
    @Body() body: unknown,
  ) {
    return this.fees.updateFeeStatus(user, matterId, feeId, body);
  }
}

@Module({
  controllers: [ObligationsController],
  providers: [ObligationsService, FeesService, ReminderEngineService],
  exports: [ObligationsService, ReminderEngineService],
})
export class ObligationsModule {}
