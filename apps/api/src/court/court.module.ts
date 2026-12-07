import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AddNonWorkingDaysSchema,
  COURT_LABELS,
  COURT_RULES,
  CONCLUDING_OUTCOMES,
  CauseListQuerySchema,
  ComputeDeadlineSchema,
  ConfirmCourtRuleSchema,
  CreateCourtCaseSchema,
  HEARING_OUTCOME_LABELS,
  HEARING_PURPOSE_LABELS,
  RecordHearingOutcomeSchema,
  ScheduleHearingSchema,
  UpdateCourtCaseSchema,
  addCalendarDays,
  computeCourtDeadline,
  findCourtRule,
  fixedNigerianHolidays,
  type CourtCalendar,
  type CourtCode,
  type CourtRule,
  type HearingPurpose,
  type NonWorkingDay,
} from '@legalos/contracts';
import { withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CurrentWorkspaceUser,
  DbService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';
import {
  assertEligibleResponsible,
  cancelPendingReminders,
  formatLagosDate,
  scheduleObligationReminders,
} from '../obligations/reminder-schedule.js';
import { queueAutomaticUpdate } from '../client-updates/client-updates.module.js';

/**
 * Court diary: cases on a matter, the chain of court dates, and litigation
 * deadlines computed from court rules. A hearing date and every rule deadline
 * is also an obligation, so reminders and the firm-wide deadline register
 * work the same way for litigation as for everything else.
 */

const HEARING_REMINDER_DAYS = [7, 1];
const FILING_REMINDER_DAYS = [7, 3, 1];
/** Registries close in the afternoon; a filing is due by 4pm Lagos time. */
const FILING_CUTOFF = '16:00';

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

/** Today's date in Lagos. */
export function lagosToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 60 * 60_000).toISOString().slice(0, 10);
}

const lagosInstant = (date: string, time: string) => new Date(`${date}T${time}:00+01:00`);
const prettyDate = (date: string) => formatLagosDate(lagosInstant(date, '12:00'));

interface MatterRow {
  id: string;
  reference_code: string;
  title: string;
  is_restricted: boolean;
  created_by_user_id: string;
}

interface CaseRow {
  id: string;
  matter_id: string;
  court_code: CourtCode;
  court_name: string;
  division: string | null;
  suit_number: string;
  judge: string | null;
  courtroom: string | null;
  our_side: string;
  other_side: string | null;
  status: 'ACTIVE' | 'CONCLUDED';
  concluded_outcome: string | null;
  concluded_at: Date | null;
  created_at: Date;
}

interface HearingRow {
  id: string;
  matter_id: string;
  case_id: string;
  hearing_date: string;
  hearing_time: string | null;
  purpose: HearingPurpose;
  appearing_user_id: string | null;
  status: 'SCHEDULED' | 'DONE' | 'VACATED';
  outcome: string | null;
  adjournment_reason: string | null;
  counsel_note: string | null;
  client_summary: string | null;
  share_with_client: boolean;
  previous_hearing_id: string | null;
  next_hearing_id: string | null;
  obligation_id: string | null;
  recorded_at: Date | null;
}

async function loadMatter(client: PoolClient, matterId: string): Promise<MatterRow> {
  const res = await client.query<MatterRow>(
    'SELECT id, reference_code, title, is_restricted, created_by_user_id FROM matters WHERE id = $1',
    [matterId],
  );
  if (!res.rows[0]) throw new NotFoundException('Matter not found or access denied.');
  return res.rows[0];
}

async function loadCase(client: PoolClient, matterId: string, caseId: string, lock = false): Promise<CaseRow> {
  const res = await client.query<CaseRow>(
    `SELECT * FROM court_cases WHERE id = $1 AND matter_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [caseId, matterId],
  );
  if (!res.rows[0]) throw new NotFoundException('Case not found on this matter.');
  return res.rows[0];
}

/** Hearing columns with date and time as plain strings. */
function hearingColumns(alias = ''): string {
  const a = alias ? `${alias}.` : '';
  return `${a}id, ${a}matter_id, ${a}case_id, to_char(${a}hearing_date, 'YYYY-MM-DD') AS hearing_date,
    to_char(${a}hearing_time, 'HH24:MI') AS hearing_time, ${a}purpose, ${a}appearing_user_id, ${a}status, ${a}outcome,
    ${a}adjournment_reason, ${a}counsel_note, ${a}client_summary, ${a}share_with_client, ${a}previous_hearing_id,
    ${a}next_hearing_id, ${a}obligation_id, ${a}recorded_at`;
}

function portalScope(share: boolean): { scope: string; roles: string[] } {
  return share ? { scope: 'SELECTED_PARTY_ROLES', roles: ['CLIENT'] } : { scope: 'INTERNAL_ONLY', roles: [] };
}

export interface EffectiveRule extends CourtRule {
  defaultAmount: number;
  confirmed: { by: string; at: string; note: string | null } | null;
}

@Injectable()
export class CourtService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  // ─── Rules & calendar ──────────────────────────────────────────────────

  private async effectiveRules(client: PoolClient): Promise<EffectiveRule[]> {
    const res = await client.query<{ rule_id: string; amount: number; note: string | null; confirmed_at: Date; full_name: string }>(
      `SELECT s.rule_id, s.amount, s.note, s.confirmed_at, u.full_name
         FROM court_rule_settings s JOIN users u ON u.id = s.confirmed_by_user_id`,
    );
    const byId = new Map(res.rows.map((r) => [r.rule_id, r]));
    return COURT_RULES.map((rule) => {
      const s = byId.get(rule.id);
      return {
        ...rule,
        defaultAmount: rule.amount,
        amount: s ? s.amount : rule.amount,
        confirmed: s ? { by: s.full_name, at: s.confirmed_at.toISOString(), note: s.note } : null,
      };
    });
  }

  private async calendar(client: PoolClient, fromDate: string): Promise<CourtCalendar> {
    const res = await client.query<{ day: string; name: string; kind: 'HOLIDAY' | 'VACATION' }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, name, kind FROM court_non_working_days
        WHERE day >= $1::date - 7 ORDER BY day`,
      [fromDate],
    );
    return { extra: res.rows.map((r) => ({ date: r.day, name: r.name, kind: r.kind })) };
  }

  async rules(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const today = lagosToday();
      const year = Number(today.slice(0, 4));
      const firmDays = await client.query<{ id: string; day: string; name: string; kind: string }>(
        `SELECT id, to_char(day, 'YYYY-MM-DD') AS day, name, kind FROM court_non_working_days
          WHERE day >= $1::date - 31 ORDER BY day LIMIT 400`,
        [today],
      );
      return {
        rules: await this.effectiveRules(client),
        courts: COURT_LABELS,
        publicHolidays: [...fixedNigerianHolidays(year), ...fixedNigerianHolidays(year + 1)].filter((h) => h.date >= today),
        firmDays: firmDays.rows,
      };
    });
  }

  async confirmRule(actor: WorkspaceClaims, ruleId: string, raw: unknown) {
    const rule = findCourtRule(ruleId);
    if (!rule) throw new NotFoundException('Unknown court rule.');
    const input = parseOrThrow(ConfirmCourtRuleSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const prev = await client.query<{ amount: number }>('SELECT amount FROM court_rule_settings WHERE rule_id = $1', [ruleId]);
      await client.query(
        `INSERT INTO court_rule_settings (tenant_id, rule_id, amount, note, confirmed_by_user_id)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id, rule_id) DO UPDATE
           SET amount = EXCLUDED.amount, note = EXCLUDED.note,
               confirmed_by_user_id = EXCLUDED.confirmed_by_user_id, confirmed_at = now()`,
        [actor.tenantId, ruleId, input.amount, input.note ?? null, actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_RULE_CONFIRMED',
        entityType: 'court_rule',
        entityId: actor.tenantId,
        payload: {
          ruleId,
          amount: input.amount,
          unit: rule.unit,
          defaultAmount: rule.amount,
          previousAmount: prev.rows[0]?.amount ?? null,
          note: input.note ?? null,
        },
      });
      return { ruleId, amount: input.amount, unit: rule.unit };
    });
  }

  async addNonWorkingDays(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(AddNonWorkingDaysSchema, raw);
    const to = input.to ?? input.from;
    if (to < input.from) throw new BadRequestException('The end date is before the start date.');
    const days: string[] = [];
    for (let d = input.from; d <= to; d = addCalendarDays(d, 1)) {
      days.push(d);
      if (days.length > 120) throw new BadRequestException('Enter at most 120 days at a time.');
    }
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      let added = 0;
      for (const d of days) {
        const r = await client.query(
          `INSERT INTO court_non_working_days (tenant_id, day, name, kind, created_by_user_id)
           VALUES ($1,$2::date,$3,$4,$5) ON CONFLICT (tenant_id, day, kind) DO NOTHING`,
          [actor.tenantId, d, input.name, input.kind, actor.sub],
        );
        added += r.rowCount ?? 0;
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_CALENDAR_UPDATED',
        entityType: 'court_calendar',
        entityId: actor.tenantId,
        payload: { kind: input.kind, name: input.name, from: input.from, to, added },
      });
      return { added };
    });
  }

  async removeNonWorkingDay(actor: WorkspaceClaims, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<{ day: string; name: string; kind: string }>(
        `DELETE FROM court_non_working_days WHERE id = $1 RETURNING to_char(day, 'YYYY-MM-DD') AS day, name, kind`,
        [id],
      );
      if (!r.rows[0]) throw new NotFoundException('Day not found.');
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_CALENDAR_UPDATED',
        entityType: 'court_calendar',
        entityId: actor.tenantId,
        payload: { removed: r.rows[0] },
      });
      return { removed: true };
    });
  }

  async compute(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(ComputeDeadlineSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      let amount = input.amount;
      let unit = input.unit;
      let rule: EffectiveRule | undefined;
      if (input.ruleId) {
        rule = (await this.effectiveRules(client)).find((r) => r.id === input.ruleId);
        amount = rule!.amount;
        unit = rule!.unit;
      }
      if (!amount || !unit) throw new BadRequestException('Choose a rule, or enter a number of days or months.');
      const result = computeCourtDeadline(input.startDate, amount, unit, await this.calendar(client, input.startDate));
      return { ...result, amount, unit, rule: rule ?? null };
    });
  }

  // ─── Cases ─────────────────────────────────────────────────────────────

  async listForMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const cases = await client.query<CaseRow>('SELECT * FROM court_cases WHERE matter_id = $1 ORDER BY created_at', [matterId]);
      const hearings = await client.query<HearingRow & { appearing_name: string | null; recorded_by_name: string | null }>(
        `SELECT ${hearingColumns('h')},
                ua.full_name AS appearing_name, ur.full_name AS recorded_by_name
           FROM court_hearings h
           LEFT JOIN users ua ON ua.id = h.appearing_user_id
           LEFT JOIN users ur ON ur.id = h.recorded_by_user_id
          WHERE h.matter_id = $1
          ORDER BY h.hearing_date DESC, h.created_at DESC`,
        [matterId],
      );
      const deadlines = await client.query<{
        id: string;
        court_case_id: string;
        court_rule_id: string;
        title: string;
        due_date: Date;
        status: string;
        start_date: string | null;
        responsible_name: string | null;
      }>(
        `SELECT o.id, o.court_case_id, o.court_rule_id, o.title, o.due_date, o.status,
                to_char(o.court_rule_start_date, 'YYYY-MM-DD') AS start_date, u.full_name AS responsible_name
           FROM obligations o LEFT JOIN users u ON u.id = o.responsible_user_id
          WHERE o.matter_id = $1 AND o.court_rule_id IS NOT NULL
          ORDER BY o.due_date`,
        [matterId],
      );
      const rules = await this.effectiveRules(client);
      return {
        today: lagosToday(),
        cases: cases.rows.map((c) => ({
          ...c,
          courtLabel: COURT_LABELS[c.court_code],
          rules: rules.filter((r) => r.courts.includes(c.court_code)),
          hearings: hearings.rows.filter((h) => h.case_id === c.id),
          deadlines: deadlines.rows
            .filter((d) => d.court_case_id === c.id)
            .map((d) => ({ ...d, due_date: new Date(d.due_date).toISOString() })),
        })),
      };
    });
  }

  async createCase(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CreateCourtCaseSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const dup = await client.query('SELECT 1 FROM court_cases WHERE matter_id = $1 AND lower(suit_number) = lower($2)', [
        matterId,
        input.suitNumber,
      ]);
      if (dup.rowCount) throw new ConflictException('This suit number is already on this matter.');
      const ins = await client.query<{ id: string }>(
        `INSERT INTO court_cases (tenant_id, matter_id, court_code, court_name, division, suit_number, judge, courtroom,
                                  our_side, other_side, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          input.court,
          input.courtName,
          input.division || null,
          input.suitNumber,
          input.judge || null,
          input.courtroom || null,
          input.ourSide,
          input.otherSide || null,
          actor.sub,
        ],
      );
      const caseId = ins.rows[0]!.id;
      await client.query(
        `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label)
         VALUES ($1,$2,'COURT_CASE_ADDED',$3,$4)`,
        [actor.tenantId, matterId, `Case ${input.suitNumber} at ${input.courtName} added to the court diary.`, actor.email],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_CASE_ADDED',
        entityType: 'court_case',
        entityId: caseId,
        payload: { court: input.court, courtName: input.courtName, suitNumber: input.suitNumber, ourSide: input.ourSide },
      });
      let hearingId: string | null = null;
      if (input.firstHearing) {
        const c = await loadCase(client, matterId, caseId);
        hearingId = await this.insertHearing(client, actor, matter, c, { ...input.firstHearing, shareWithClient: true }, null);
      }
      return { caseId, hearingId };
    });
  }

  async updateCase(actor: WorkspaceClaims, matterId: string, caseId: string, raw: unknown) {
    const input = parseOrThrow(UpdateCourtCaseSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const c = await loadCase(client, matterId, caseId, true);
      const next = {
        court_name: input.courtName ?? c.court_name,
        division: input.division !== undefined ? input.division || null : c.division,
        suit_number: input.suitNumber ?? c.suit_number,
        judge: input.judge !== undefined ? input.judge || null : c.judge,
        courtroom: input.courtroom !== undefined ? input.courtroom || null : c.courtroom,
        other_side: input.otherSide !== undefined ? input.otherSide || null : c.other_side,
      };
      const clash = await client.query(
        'SELECT 1 FROM court_cases WHERE matter_id = $1 AND lower(suit_number) = lower($2) AND id <> $3',
        [matterId, next.suit_number, caseId],
      );
      if (clash.rowCount) throw new ConflictException('Another case on this matter already has that suit number.');
      await client.query(
        `UPDATE court_cases SET court_name = $1, division = $2, suit_number = $3, judge = $4, courtroom = $5,
                other_side = $6, updated_at = now() WHERE id = $7`,
        [next.court_name, next.division, next.suit_number, next.judge, next.courtroom, next.other_side, caseId],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_CASE_UPDATED',
        entityType: 'court_case',
        entityId: caseId,
        payload: {
          changed: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
          previousSuitNumber: c.suit_number,
          suitNumber: next.suit_number,
        },
      });
      return { caseId };
    });
  }

  // ─── Hearings ──────────────────────────────────────────────────────────

  /**
   * The suggested person (e.g. last time's counsel) if they can still work on
   * this matter; otherwise the person recording. Someone who has left the
   * firm or been walled off shouldn't block saving what happened in court.
   */
  private async eligibleOr(client: PoolClient, actor: WorkspaceClaims, matter: MatterRow, suggested: string | null | undefined) {
    if (!suggested) return actor.sub;
    try {
      await assertEligibleResponsible(client, actor.tenantId, matter, suggested);
      return suggested;
    } catch {
      return actor.sub;
    }
  }

  /** Inserts a scheduled court date plus its HEARING_DATE obligation and reminders. */
  private async insertHearing(
    client: PoolClient,
    actor: WorkspaceClaims,
    matter: MatterRow,
    c: CaseRow,
    h: { date: string; time?: string; purpose: HearingPurpose; appearingUserId?: string; shareWithClient: boolean },
    previousHearingId: string | null,
    opts: { defaultAppearingUserId?: string | null; announce?: boolean } = {},
  ): Promise<string> {
    if (c.status === 'CONCLUDED') throw new ConflictException('This case is concluded. Add a new case for an appeal.');
    const appearing = h.appearingUserId ?? (await this.eligibleOr(client, actor, matter, opts.defaultAppearingUserId));
    await assertEligibleResponsible(client, actor.tenantId, matter, appearing);
    const open = await client.query<{ hearing_date: string }>(
      `SELECT to_char(hearing_date, 'YYYY-MM-DD') AS hearing_date FROM court_hearings WHERE case_id = $1 AND status = 'SCHEDULED'`,
      [c.id],
    );
    if (open.rows[0]) {
      throw new ConflictException(
        `This case already has a date on ${prettyDate(open.rows[0].hearing_date)}. Record what happened then, or vacate it, first.`,
      );
    }
    const when = lagosInstant(h.date, h.time ?? '09:00');
    const purposeLabel = HEARING_PURPOSE_LABELS[h.purpose];
    const title = `Court: ${purposeLabel} in ${c.suit_number}`;
    const ob = await client.query<{ id: string }>(
      `INSERT INTO obligations (tenant_id, matter_id, title, description, obligation_type, due_date, status,
                                reminder_channels, reminder_offsets_days, responsible_user_id, verified_human_origin,
                                created_by_user_id, court_case_id)
       VALUES ($1,$2,$3,$4,'HEARING_DATE',$5::timestamptz,$6,ARRAY['EMAIL']::text[],$7,$8,true,$9,$10) RETURNING id`,
      [
        actor.tenantId,
        matter.id,
        title,
        `${c.court_name}${c.division ? `, ${c.division}` : ''}${c.courtroom ? `, ${c.courtroom}` : ''}${c.judge ? ` before ${c.judge}` : ''}.`,
        when.toISOString(),
        when.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
        HEARING_REMINDER_DAYS,
        appearing,
        actor.sub,
        c.id,
      ],
    );
    const obligationId = ob.rows[0]!.id;
    await scheduleObligationReminders(client, {
      tenantId: actor.tenantId,
      matterId: matter.id,
      matterReference: matter.reference_code,
      obligationId,
      title,
      dueDate: when,
      channels: ['EMAIL'],
      offsetsDays: HEARING_REMINDER_DAYS,
      recipientUserId: appearing,
    });
    const ins = await client.query<{ id: string }>(
      `INSERT INTO court_hearings (tenant_id, matter_id, case_id, hearing_date, hearing_time, purpose, appearing_user_id,
                                   share_with_client, previous_hearing_id, obligation_id, created_by_user_id)
       VALUES ($1,$2,$3,$4::date,$5::time,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [actor.tenantId, matter.id, c.id, h.date, h.time ?? null, h.purpose, appearing, h.shareWithClient, previousHearingId, obligationId, actor.sub],
    );
    const hearingId = ins.rows[0]!.id;
    // When the date comes from recording an outcome, that update already tells the client.
    if (opts.announce !== false) {
      const vis = portalScope(h.shareWithClient);
      await client.query(
        `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
         VALUES ($1,$2,'COURT_DATE_SET',$3,$4,$5,$6)`,
        [
          actor.tenantId,
          matter.id,
          `Court date: ${prettyDate(h.date)}${h.time ? ` at ${h.time}` : ''} for ${purposeLabel.toLowerCase()} (${c.suit_number}).`,
          'Your legal team',
          vis.scope,
          vis.roles,
        ],
      );
      await queueAutomaticUpdate(client, {
        tenantId: actor.tenantId,
        matterId: matter.id,
        kind: 'COURT_DATE_SET',
        body: `Court date: ${prettyDate(h.date)}${h.time ? ` at ${h.time}` : ''} for ${purposeLabel.toLowerCase()} (${c.suit_number}).`,
        audienceRoles: vis.roles,
      });
    }
    await this.audit.appendEvent(client, {
      tenantId: actor.tenantId,
      matterId: matter.id,
      actorUserId: actor.sub,
      actorMode: 'WORKSPACE',
      action: 'COURT_DATE_SET',
      entityType: 'court_hearing',
      entityId: hearingId,
      payload: { caseId: c.id, date: h.date, time: h.time ?? null, purpose: h.purpose, appearingUserId: appearing, previousHearingId },
    });
    return hearingId;
  }

  async scheduleHearing(actor: WorkspaceClaims, matterId: string, caseId: string, raw: unknown) {
    const input = parseOrThrow(ScheduleHearingSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const c = await loadCase(client, matterId, caseId, true);
      const hearingId = await this.insertHearing(client, actor, matter, c, input, null);
      return { hearingId };
    });
  }

  private async lockHearing(client: PoolClient, matterId: string, hearingId: string): Promise<HearingRow> {
    const res = await client.query<HearingRow>(
      `SELECT ${hearingColumns()} FROM court_hearings WHERE id = $1 AND matter_id = $2 FOR UPDATE`,
      [hearingId, matterId],
    );
    if (!res.rows[0]) throw new NotFoundException('Court date not found on this matter.');
    return res.rows[0];
  }

  private async closeHearingObligation(client: PoolClient, actor: WorkspaceClaims, h: HearingRow, status: 'FULFILLED' | 'CANCELLED', note: string) {
    if (!h.obligation_id) return;
    await client.query(
      `UPDATE obligations SET status = $1, status_note = $2, updated_at = now(),
              fulfilled_at = CASE WHEN $1 = 'FULFILLED' THEN now() ELSE fulfilled_at END,
              fulfilled_by_user_id = CASE WHEN $1 = 'FULFILLED' THEN $3::uuid ELSE fulfilled_by_user_id END
        WHERE id = $4 AND status IN ('ACTIVE','OVERDUE')`,
      [status, note, actor.sub, h.obligation_id],
    );
    await cancelPendingReminders(client, h.obligation_id, status === 'FULFILLED' ? 'HEARING_RECORDED' : 'HEARING_VACATED');
  }

  async vacateHearing(actor: WorkspaceClaims, matterId: string, hearingId: string, raw: unknown) {
    const { reason } = parseOrThrow(z.object({ reason: z.string().trim().min(5).max(300) }), raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await loadMatter(client, matterId);
      const h = await this.lockHearing(client, matterId, hearingId);
      if (h.status !== 'SCHEDULED') throw new ConflictException('Only an upcoming date can be vacated.');
      await client.query(`UPDATE court_hearings SET status = 'VACATED', counsel_note = $1 WHERE id = $2`, [reason, hearingId]);
      await this.closeHearingObligation(client, actor, h, 'CANCELLED', `Vacated: ${reason}`);
      const vis = portalScope(h.share_with_client);
      await client.query(
        `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
         VALUES ($1,$2,'COURT_DATE_VACATED',$3,$4,$5,$6)`,
        [actor.tenantId, matterId, `The court date of ${prettyDate(h.hearing_date)} will not go ahead.`, 'Your legal team', vis.scope, vis.roles],
      );
      await queueAutomaticUpdate(client, {
        tenantId: actor.tenantId,
        matterId,
        kind: 'COURT_DATE_VACATED',
        body: `The court date of ${prettyDate(h.hearing_date)} will not go ahead. We will tell you the new date.`,
        audienceRoles: vis.roles,
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_DATE_VACATED',
        entityType: 'court_hearing',
        entityId: hearingId,
        payload: { date: h.hearing_date, reason },
      });
      return { hearingId, status: 'VACATED' };
    });
  }

  /**
   * "What happened in court": closes the date, sets the next one, and creates
   * any rule deadlines, all in one transaction.
   */
  async recordOutcome(actor: WorkspaceClaims, matterId: string, hearingId: string, raw: unknown) {
    const input = parseOrThrow(RecordHearingOutcomeSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matter = await loadMatter(client, matterId);
      const h = await this.lockHearing(client, matterId, hearingId);
      if (h.status !== 'SCHEDULED') throw new ConflictException('What happened on this date was already recorded.');
      const today = lagosToday();
      if (h.hearing_date > today) {
        throw new BadRequestException(`This date is ${prettyDate(h.hearing_date)}. Record what happened once it has arrived, or vacate it.`);
      }
      const c = await loadCase(client, matterId, h.case_id, true);
      if (input.nextHearing && input.nextHearing.date <= h.hearing_date) {
        throw new BadRequestException('The next date must be after this one.');
      }

      const outcomeLabel = HEARING_OUTCOME_LABELS[input.outcome];
      await client.query(
        `UPDATE court_hearings
            SET status = 'DONE', outcome = $1, adjournment_reason = $2, counsel_note = $3, client_summary = $4,
                share_with_client = $5, recorded_by_user_id = $6, recorded_at = now()
          WHERE id = $7`,
        [input.outcome, input.adjournmentReason || null, input.counselNote || null, input.clientSummary || null, input.shareWithClient, actor.sub, hearingId],
      );
      await this.closeHearingObligation(client, actor, h, 'FULFILLED', outcomeLabel);

      let nextHearingId: string | null = null;
      if (input.nextHearing) {
        nextHearingId = await this.insertHearing(
          client,
          actor,
          matter,
          c,
          { ...input.nextHearing, shareWithClient: input.shareWithClient },
          hearingId,
          { defaultAppearingUserId: h.appearing_user_id, announce: false },
        );
        await client.query('UPDATE court_hearings SET next_hearing_id = $1 WHERE id = $2', [nextHearingId, hearingId]);
      }
      if (CONCLUDING_OUTCOMES.includes(input.outcome)) {
        await client.query(
          `UPDATE court_cases SET status = 'CONCLUDED', concluded_outcome = $1, concluded_at = now(), updated_at = now() WHERE id = $2`,
          [input.outcome, c.id],
        );
      }

      // Rule deadlines.
      const rules = await this.effectiveRules(client);
      const cal = await this.calendar(client, h.hearing_date);
      const created: { obligationId: string; ruleId: string; dueDate: string; vacationWarning: string | null }[] = [];
      for (const d of input.deadlines) {
        const rule = rules.find((r) => r.id === d.ruleId)!;
        if (!rule.courts.includes(c.court_code)) {
          throw new BadRequestException(`"${rule.title}" does not apply to the ${COURT_LABELS[c.court_code]}.`);
        }
        const responsible = d.responsibleUserId ?? (await this.eligibleOr(client, actor, matter, h.appearing_user_id));
        await assertEligibleResponsible(client, actor.tenantId, matter, responsible);
        const calc = computeCourtDeadline(d.startDate, rule.amount, rule.unit, cal);
        const due = lagosInstant(calc.dueDate, FILING_CUTOFF);
        const title = `${rule.title}: ${c.suit_number}`;
        const description = [
          `${rule.amount} ${rule.unit === 'DAYS' ? 'days' : 'months'} from ${rule.startsFrom.toLowerCase()} (${prettyDate(d.startDate)}).`,
          `Source: ${rule.source}.`,
          rule.basis === 'STATUTE'
            ? 'Period set by statute.'
            : rule.confirmed
              ? `Day count confirmed by ${rule.confirmed.by}.`
              : 'Default day count: not yet confirmed by the firm. Check it against the current rules.',
          ...calc.explanation,
          ...(calc.vacationWarning ? [calc.vacationWarning] : []),
        ].join(' ');
        const ob = await client.query<{ id: string }>(
          `INSERT INTO obligations (tenant_id, matter_id, title, description, obligation_type, due_date, status,
                                    reminder_channels, reminder_offsets_days, responsible_user_id, verified_human_origin,
                                    created_by_user_id, court_case_id, court_rule_id, court_rule_start_date)
           VALUES ($1,$2,$3,$4,'FILING',$5::timestamptz,$6,ARRAY['EMAIL']::text[],$7,$8,true,$9,$10,$11,$12::date) RETURNING id`,
          [
            actor.tenantId,
            matterId,
            title,
            description.slice(0, 2000),
            due.toISOString(),
            due.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
            FILING_REMINDER_DAYS,
            responsible,
            actor.sub,
            c.id,
            rule.id,
            d.startDate,
          ],
        );
        const obligationId = ob.rows[0]!.id;
        await scheduleObligationReminders(client, {
          tenantId: actor.tenantId,
          matterId,
          matterReference: matter.reference_code,
          obligationId,
          title,
          dueDate: due,
          channels: ['EMAIL'],
          offsetsDays: FILING_REMINDER_DAYS,
          recipientUserId: responsible,
        });
        created.push({ obligationId, ruleId: rule.id, dueDate: calc.dueDate, vacationWarning: calc.vacationWarning });
      }

      // One line for the client; the reason and internal note stay internal.
      const next = input.nextHearing;
      const autoSummary =
        input.outcome === 'ADJOURNED'
          ? `Your case ${c.suit_number} came up on ${prettyDate(h.hearing_date)} and was adjourned to ${prettyDate(next!.date)} for ${HEARING_PURPOSE_LABELS[next!.purpose].toLowerCase()}.`
          : input.outcome === 'COURT_DID_NOT_SIT'
            ? `The court did not sit on ${prettyDate(h.hearing_date)} in ${c.suit_number}. The new date is ${prettyDate(next!.date)}.`
            : `${outcomeLabel} in ${c.suit_number} on ${prettyDate(h.hearing_date)}.${next ? ` Next date: ${prettyDate(next.date)}.` : ''}`;
      const vis = portalScope(input.shareWithClient);
      await client.query(
        `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles)
         VALUES ($1,$2,'COURT_OUTCOME',$3,$4,$5,$6)`,
        [actor.tenantId, matterId, (input.clientSummary || autoSummary).slice(0, 600), 'Your legal team', vis.scope, vis.roles],
      );
      await queueAutomaticUpdate(client, {
        tenantId: actor.tenantId,
        matterId,
        kind: 'COURT_OUTCOME',
        body: (input.clientSummary || autoSummary).slice(0, 600),
        audienceRoles: vis.roles,
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_OUTCOME_RECORDED',
        entityType: 'court_hearing',
        entityId: hearingId,
        payload: {
          caseId: c.id,
          date: h.hearing_date,
          outcome: input.outcome,
          adjournmentReason: input.adjournmentReason ?? null,
          nextHearingId,
          nextDate: next?.date ?? null,
          deadlines: created.map((d) => ({ ruleId: d.ruleId, dueDate: d.dueDate })),
          sharedWithClient: input.shareWithClient,
        },
      });
      return {
        hearingId,
        outcome: input.outcome,
        nextHearingId,
        caseConcluded: CONCLUDING_OUTCOMES.includes(input.outcome),
        deadlines: created,
      };
    });
  }

  // ─── Cause list ────────────────────────────────────────────────────────

  async causeList(actor: WorkspaceClaims, raw: unknown) {
    const q = parseOrThrow(CauseListQuerySchema, raw ?? {});
    const today = lagosToday();
    const from = q.from ?? today;
    const to = q.to ?? addCalendarDays(from, 13);
    if (to < from) throw new BadRequestException('"to" is before "from".');
    if (addCalendarDays(from, 92) < to) throw new BadRequestException('Show at most three months at a time.');
    const mine = q.mine === 'true';
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const select = `
        SELECT h.id, h.matter_id, h.case_id, to_char(h.hearing_date, 'YYYY-MM-DD') AS hearing_date,
               to_char(h.hearing_time, 'HH24:MI') AS hearing_time, h.purpose, h.status, h.outcome,
               h.appearing_user_id, u.full_name AS appearing_name,
               c.suit_number, c.court_code, c.court_name, c.division, c.judge, c.courtroom, c.our_side, c.other_side,
               m.reference_code AS matter_reference, m.title AS matter_title
          FROM court_hearings h
          JOIN court_cases c ON c.id = h.case_id
          JOIN matters m ON m.id = h.matter_id
          LEFT JOIN users u ON u.id = h.appearing_user_id`;
      const listed = await client.query(
        `${select}
          WHERE h.hearing_date BETWEEN $1::date AND $2::date AND h.status <> 'VACATED'
            AND ($3::uuid IS NULL OR h.appearing_user_id = $3)
          ORDER BY h.hearing_date, h.hearing_time NULLS LAST, c.court_name, c.suit_number
          LIMIT 1000`,
        [from, to, mine ? actor.sub : null],
      );
      // Dates that have passed with nothing recorded: the diary's to-do list.
      const missing = await client.query(
        `${select}
          WHERE h.hearing_date < $1::date AND h.status = 'SCHEDULED'
            AND ($2::uuid IS NULL OR h.appearing_user_id = $2)
          ORDER BY h.hearing_date LIMIT 200`,
        [today, mine ? actor.sub : null],
      );
      return { today, from, to, mine, hearings: listed.rows, outcomeMissing: missing.rows };
    });
  }
}

@Controller('api/v1')
export class CourtController {
  constructor(private readonly court: CourtService) {}

  @Get('court/cause-list')
  @RequirePermissions('matter:read')
  causeList(@CurrentWorkspaceUser() user: WorkspaceClaims, @Query() query: unknown) {
    return this.court.causeList(user, query);
  }

  @Get('court/rules')
  @RequirePermissions('matter:read')
  rules(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.court.rules(user);
  }

  @Post('court/rules/:ruleId')
  @RequirePermissions('court_rules:confirm')
  confirmRule(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('ruleId') ruleId: string, @Body() body: unknown) {
    return this.court.confirmRule(user, ruleId, body);
  }

  @Post('court/calendar')
  @RequirePermissions('court_rules:confirm')
  addDays(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.court.addNonWorkingDays(user, body);
  }

  @Delete('court/calendar/:id')
  @RequirePermissions('court_rules:confirm')
  removeDay(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.court.removeNonWorkingDay(user, id);
  }

  @Post('court/compute')
  @RequirePermissions('matter:read')
  compute(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.court.compute(user, body);
  }

  @Get('matters/:matterId/court')
  @RequirePermissions('matter:read')
  list(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.court.listForMatter(user, matterId);
  }

  @Post('matters/:matterId/court/cases')
  @RequirePermissions('matter:update', 'obligation:manage')
  createCase(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.court.createCase(user, matterId, body);
  }

  @Patch('matters/:matterId/court/cases/:caseId')
  @RequirePermissions('matter:update')
  updateCase(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('caseId', new ParseUUIDPipe()) caseId: string,
    @Body() body: unknown,
  ) {
    return this.court.updateCase(user, matterId, caseId, body);
  }

  @Post('matters/:matterId/court/cases/:caseId/hearings')
  @RequirePermissions('matter:update', 'obligation:manage')
  schedule(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('caseId', new ParseUUIDPipe()) caseId: string,
    @Body() body: unknown,
  ) {
    return this.court.scheduleHearing(user, matterId, caseId, body);
  }

  @Post('matters/:matterId/court/hearings/:hearingId/outcome')
  @RequirePermissions('matter:update', 'obligation:manage')
  outcome(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('hearingId', new ParseUUIDPipe()) hearingId: string,
    @Body() body: unknown,
  ) {
    return this.court.recordOutcome(user, matterId, hearingId, body);
  }

  @Post('matters/:matterId/court/hearings/:hearingId/vacate')
  @RequirePermissions('matter:update', 'obligation:manage')
  vacate(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('hearingId', new ParseUUIDPipe()) hearingId: string,
    @Body() body: unknown,
  ) {
    return this.court.vacateHearing(user, matterId, hearingId, body);
  }
}

@Module({
  controllers: [CourtController],
  providers: [CourtService],
})
export class CourtModule {}

export type { NonWorkingDay };
