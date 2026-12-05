import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { ReminderChannel } from '@legalos/contracts';

const DAY_MS = 86_400_000;

export function formatLagosDate(d: Date): string {
  return d.toLocaleDateString('en-GB', {
    timeZone: 'Africa/Lagos',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/** Cancels reminders that have not gone out yet for one obligation. */
export async function cancelPendingReminders(
  client: PoolClient,
  obligationId: string,
  reason: string,
): Promise<number> {
  const res = await client.query(
    `UPDATE reminder_outbox SET status = 'CANCELLED', last_error = $2
      WHERE obligation_id = $1 AND status = 'PENDING'`,
    [obligationId, reason],
  );
  return res.rowCount ?? 0;
}

/**
 * (Re)builds the UPCOMING reminder rows for an obligation inside the caller's
 * transaction, so reminders exist if and only if the obligation was saved.
 *
 * One row per channel per offset that is still in the future. If some offsets
 * have already passed (e.g. an obligation created 3 days before its due date
 * with offsets 30/7/1) a single catch-up reminder goes out straight away.
 * Rows are keyed by obligation + channel + offset + due date, so editing an
 * obligation without moving its date never sends a reminder twice.
 */
export async function scheduleObligationReminders(
  client: PoolClient,
  params: {
    tenantId: string;
    matterId: string;
    matterReference: string;
    obligationId: string;
    title: string;
    dueDate: Date;
    channels: readonly ReminderChannel[];
    offsetsDays: readonly number[];
    recipientUserId: string;
    now?: Date;
  },
): Promise<{ queued: number; skippedNoAddress: number }> {
  const now = params.now ?? new Date();
  await cancelPendingReminders(client, params.obligationId, 'RESCHEDULED');
  if (params.dueDate.getTime() <= now.getTime()) {
    return { queued: 0, skippedNoAddress: 0 }; // the overdue sweep takes over
  }

  const userRes = await client.query<{ email: string; phone_e164: string | null }>(
    'SELECT email, phone_e164 FROM users WHERE id = $1',
    [params.recipientUserId],
  );
  const recipient = userRes.rows[0];
  if (!recipient) return { queued: 0, skippedNoAddress: 0 };

  const dueEpoch = Math.floor(params.dueDate.getTime() / 1000);
  const slots: Array<{ key: string; at: Date; offset: number | null }> = [];
  let missedAny = false;
  for (const offset of params.offsetsDays) {
    const at = new Date(params.dueDate.getTime() - offset * DAY_MS);
    if (at.getTime() > now.getTime()) slots.push({ key: String(offset), at, offset });
    else missedAny = true;
  }
  if (missedAny) slots.push({ key: 'catchup', at: now, offset: null });

  const dueLabel = formatLagosDate(params.dueDate);
  let queued = 0;
  let skippedNoAddress = 0;
  for (const slot of slots) {
    const daysLeft = Math.max(0, Math.ceil((params.dueDate.getTime() - slot.at.getTime()) / DAY_MS));
    const when = daysLeft === 0 ? 'today' : daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`;
    const subject = `Reminder: ${params.title} [${params.matterReference}] due ${dueLabel}`;
    const body = `LegalOS: "${params.title}" on matter ${params.matterReference} is due ${when} (${dueLabel}).`;
    for (const channel of params.channels) {
      const address = channel === 'EMAIL' ? recipient.email : recipient.phone_e164;
      const dedupeKey = `${params.obligationId}:UPCOMING:${channel}:${slot.key}:${dueEpoch}`;
      await client.query(
        `INSERT INTO reminder_outbox (
           tenant_id, matter_id, obligation_id, channel, kind, offset_days,
           recipient_user_id, recipient_address, subject, body, scheduled_for,
           status, last_error, dedupe_key
         ) VALUES ($1,$2,$3,$4,'UPCOMING',$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (dedupe_key) DO UPDATE
           SET status = EXCLUDED.status,
               last_error = EXCLUDED.last_error,
               recipient_user_id = EXCLUDED.recipient_user_id,
               recipient_address = EXCLUDED.recipient_address,
               subject = EXCLUDED.subject,
               body = EXCLUDED.body,
               scheduled_for = EXCLUDED.scheduled_for,
               attempts = 0
         WHERE reminder_outbox.status IN ('CANCELLED', 'SKIPPED')`,
        [
          params.tenantId,
          params.matterId,
          params.obligationId,
          channel,
          slot.offset,
          params.recipientUserId,
          address,
          subject,
          body,
          slot.at.toISOString(),
          address ? 'PENDING' : 'SKIPPED',
          address ? null : 'NO_PHONE_ON_FILE',
          dedupeKey,
        ],
      );
      if (address) queued += 1;
      else skippedNoAddress += 1;
    }
  }
  return { queued, skippedNoAddress };
}

/**
 * The person an obligation is assigned to (and reminded) must be an active
 * member of the workspace who is not walled off from the matter and, for a
 * restricted matter, is on its team (or is a managing partner / its creator).
 */
export async function assertEligibleResponsible(
  client: PoolClient,
  tenantId: string,
  matter: { id: string; is_restricted: boolean; created_by_user_id: string },
  userId: string,
): Promise<void> {
  const member = await client.query<{ staff_role: string }>(
    'SELECT staff_role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2 AND is_active = true',
    [tenantId, userId],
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
