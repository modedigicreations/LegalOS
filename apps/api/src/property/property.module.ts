import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  COMPLETION_DEADLINES,
  COMPLETION_STEPS,
  CompletionSettingsSchema,
  CompletionStepCodeSchema,
  DEFAULT_COMPLETION_ROLES,
  RecordCompletionStepSchema,
  addDaysIso,
  completionProgress,
  currentCompletionStep,
  type CompletionStepCode,
  type CompletionStepStatus,
} from '@legalos/contracts';
import { withPortalContext, withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CurrentPortalUser,
  CurrentWorkspaceUser,
  DbService,
  PortalOnly,
  RequirePermissions,
  type PortalClaims,
  type WorkspaceClaims,
} from '../security/security.module.js';
import {
  assertEligibleResponsible,
  cancelPendingReminders,
  scheduleObligationReminders,
  formatLagosDate,
} from '../obligations/reminder-schedule.js';
import { lagosToday } from '../court/court.module.js';
import { queueAutomaticUpdate } from '../client-updates/client-updates.module.js';

/**
 * Property completion tracker: where each conveyance stands between accepted
 * offer and registered title. Recording a step can start the clock on the
 * next one (stamping within 30 days of execution, and the firm's own targets
 * for consent and registration); those deadlines are ordinary obligations,
 * so they get reminders and appear in the deadline register.
 */

const DEADLINE_REMINDER_DAYS = [7, 3, 1];
const DUE_TIME = '16:00';

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

interface MatterRow {
  id: string;
  reference_code: string;
  title: string;
  module: string;
  status: string;
  is_restricted: boolean;
  created_by_user_id: string;
}

interface StepRow {
  step_code: CompletionStepCode;
  status: CompletionStepStatus;
  done_on: string | null;
  reference: string | null;
  note: string | null;
  evidence_document_version_id: string | null;
  evidence_title: string | null;
  deadline_obligation_id: string | null;
  deadline_due: string | null;
  deadline_status: string | null;
  updated_at: Date;
}

const STEP_SQL = `
  SELECT s.step_code, s.status, to_char(s.done_on, 'YYYY-MM-DD') AS done_on, s.reference, s.note,
         s.evidence_document_version_id, d.title AS evidence_title, s.deadline_obligation_id,
         to_char(o.due_date AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS deadline_due, o.status AS deadline_status,
         s.updated_at
    FROM property_completion_steps s
    LEFT JOIN document_versions v ON v.id = s.evidence_document_version_id
    LEFT JOIN documents d ON d.id = v.document_id
    LEFT JOIN obligations o ON o.id = s.deadline_obligation_id`;

const ruleFor = (step: CompletionStepCode) => COMPLETION_DEADLINES.find((r) => r.step === step);

function statusMap(rows: StepRow[]) {
  return Object.fromEntries(rows.map((r) => [r.step_code, r.status])) as Partial<Record<CompletionStepCode, CompletionStepStatus>>;
}

@Injectable()
export class PropertyCompletionService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  private async matter(client: PoolClient, matterId: string, lock = false): Promise<MatterRow> {
    const r = await client.query<MatterRow>(
      `SELECT id, reference_code, title, module, status, is_restricted, created_by_user_id
         FROM matters WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
      [matterId],
    );
    if (!r.rows[0]) throw new NotFoundException('Matter not found.');
    return r.rows[0];
  }

  private async steps(client: PoolClient, matterId: string): Promise<StepRow[]> {
    const r = await client.query<StepRow>(`${STEP_SQL} WHERE s.matter_id = $1`, [matterId]);
    return r.rows;
  }

  private async settings(client: PoolClient, matterId: string) {
    const r = await client.query<{ share_with_client: boolean; target_completion_date: string | null; visible_to_party_roles: string[] }>(
      `SELECT share_with_client, to_char(target_completion_date, 'YYYY-MM-DD') AS target_completion_date, visible_to_party_roles
         FROM property_completions WHERE matter_id = $1`,
      [matterId],
    );
    return {
      shareWithClient: r.rows[0]?.share_with_client ?? true,
      targetCompletionDate: r.rows[0]?.target_completion_date ?? null,
      visibleToPartyRoles: r.rows[0]?.visible_to_party_roles ?? [...DEFAULT_COMPLETION_ROLES],
    };
  }

  private view(rows: StepRow[]) {
    const byCode = new Map(rows.map((r) => [r.step_code, r]));
    const today = lagosToday();
    const statuses = statusMap(rows);
    return {
      current: currentCompletionStep(statuses),
      progress: completionProgress(statuses),
      steps: COMPLETION_STEPS.map((s) => {
        const r = byCode.get(s.code);
        const rule = ruleFor(s.code);
        const open = r?.deadline_due && (r.deadline_status === 'ACTIVE' || r.deadline_status === 'OVERDUE');
        return {
          code: s.code,
          label: s.label,
          hint: s.hint,
          status: (r?.status ?? 'PENDING') as CompletionStepStatus,
          doneOn: r?.done_on ?? null,
          reference: r?.reference ?? null,
          note: r?.note ?? null,
          evidence: r?.evidence_document_version_id
            ? { versionId: r.evidence_document_version_id, title: r.evidence_title ?? 'Document' }
            : null,
          deadline:
            open && rule
              ? {
                  dueDate: r!.deadline_due!,
                  overdue: r!.deadline_due! < today,
                  basis: rule.basis,
                  statutory: rule.statutory,
                }
              : null,
        };
      }),
    };
  }

  async forMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const prop = await client.query<{ property_address: string; state_or_region: string }>(
        'SELECT property_address, state_or_region FROM property_transactions WHERE matter_id = $1',
        [matterId],
      );
      const docs = await client.query<{ version_id: string; title: string; version_no: number }>(
        `SELECT v.id AS version_id, d.title, v.version_no
           FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_no = d.current_version_no
          WHERE d.matter_id = $1 ORDER BY d.title`,
        [matterId],
      );
      return {
        matter: { id: m.id, reference: m.reference_code, title: m.title, module: m.module },
        property: prop.rows[0]
          ? { address: prop.rows[0].property_address, state: prop.rows[0].state_or_region }
          : null,
        settings: await this.settings(client, matterId),
        ...this.view(await this.steps(client, matterId)),
        documents: docs.rows.map((d) => ({ versionId: d.version_id, title: d.title })),
      };
    });
  }

  private async closeObligation(client: PoolClient, actor: WorkspaceClaims, obligationId: string, status: 'FULFILLED' | 'CANCELLED', note: string) {
    await client.query(
      `UPDATE obligations SET status = $1, status_note = $2, updated_at = now(),
              fulfilled_at = CASE WHEN $1 = 'FULFILLED' THEN now() ELSE fulfilled_at END,
              fulfilled_by_user_id = CASE WHEN $1 = 'FULFILLED' THEN $3::uuid ELSE fulfilled_by_user_id END
        WHERE id = $4 AND status IN ('ACTIVE','OVERDUE')`,
      [status, note, actor.sub, obligationId],
    );
    await cancelPendingReminders(client, obligationId, status === 'FULFILLED' ? 'STEP_DONE' : 'STEP_NOT_NEEDED');
  }

  /** The actor is reminded if they can be; otherwise whoever opened the matter. */
  private async responsible(client: PoolClient, actor: WorkspaceClaims, m: MatterRow): Promise<string> {
    try {
      await assertEligibleResponsible(client, actor.tenantId, m, actor.sub);
      return actor.sub;
    } catch {
      return m.created_by_user_id;
    }
  }

  private async setDeadline(client: PoolClient, actor: WorkspaceClaims, m: MatterRow, step: CompletionStepCode, triggerDate: string) {
    const rule = ruleFor(step)!;
    const existing = await client.query<{ status: CompletionStepStatus; deadline_obligation_id: string | null }>(
      'SELECT status, deadline_obligation_id FROM property_completion_steps WHERE matter_id = $1 AND step_code = $2',
      [m.id, step],
    );
    if (existing.rows[0] && existing.rows[0].status !== 'PENDING') return null;
    const dueDate = addDaysIso(triggerDate, rule.days);
    const due = new Date(`${dueDate}T${DUE_TIME}:00+01:00`);
    const status = due.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE';
    const responsible = await this.responsible(client, actor, m);
    let obligationId = existing.rows[0]?.deadline_obligation_id ?? null;
    const open = obligationId
      ? (await client.query('SELECT 1 FROM obligations WHERE id = $1 AND status IN (\'ACTIVE\',\'OVERDUE\')', [obligationId])).rows.length > 0
      : false;
    if (obligationId && open) {
      await client.query(
        'UPDATE obligations SET due_date = $1::timestamptz, status = $2, updated_at = now() WHERE id = $3',
        [due.toISOString(), status, obligationId],
      );
    } else {
      const ob = await client.query<{ id: string }>(
        `INSERT INTO obligations (tenant_id, matter_id, title, description, obligation_type, due_date, status,
                                  reminder_channels, reminder_offsets_days, responsible_user_id, verified_human_origin,
                                  created_by_user_id)
         VALUES ($1,$2,$3,$4,'FILING',$5::timestamptz,$6,ARRAY['EMAIL']::text[],$7,$8,true,$9) RETURNING id`,
        [actor.tenantId, m.id, rule.title, rule.basis, due.toISOString(), status, DEADLINE_REMINDER_DAYS, responsible, actor.sub],
      );
      obligationId = ob.rows[0]!.id;
      await client.query(
        `INSERT INTO property_completion_steps (tenant_id, matter_id, step_code, status, deadline_obligation_id, updated_by_user_id)
         VALUES ($1,$2,$3,'PENDING',$4,$5)
         ON CONFLICT (matter_id, step_code) DO UPDATE SET deadline_obligation_id = EXCLUDED.deadline_obligation_id, updated_at = now()`,
        [actor.tenantId, m.id, step, obligationId, actor.sub],
      );
    }
    await scheduleObligationReminders(client, {
      tenantId: actor.tenantId,
      matterId: m.id,
      matterReference: m.reference_code,
      obligationId,
      title: rule.title,
      dueDate: due,
      channels: ['EMAIL'],
      offsetsDays: DEADLINE_REMINDER_DAYS,
      recipientUserId: responsible,
    });
    return { step, dueDate, title: rule.title };
  }

  async recordStep(actor: WorkspaceClaims, matterId: string, codeRaw: string, raw: unknown) {
    const code = parseOrThrow(CompletionStepCodeSchema, codeRaw);
    const input = parseOrThrow(RecordCompletionStepSchema, raw);
    const today = lagosToday();
    if (input.status === 'DONE' && input.doneOn! > today) throw new BadRequestException('doneOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId, true);
      if (m.status === 'ARCHIVED') throw new ConflictException('This matter is archived.');
      if (input.evidenceDocumentVersionId) {
        const ok = await client.query('SELECT 1 FROM document_versions WHERE id = $1 AND matter_id = $2', [
          input.evidenceDocumentVersionId,
          matterId,
        ]);
        if (!ok.rows[0]) throw new BadRequestException('evidenceDocumentVersionId: not a document on this matter.');
      }
      const before = await client.query<{ status: CompletionStepStatus; deadline_obligation_id: string | null }>(
        'SELECT status, deadline_obligation_id FROM property_completion_steps WHERE matter_id = $1 AND step_code = $2',
        [matterId, code],
      );
      await client.query(
        `INSERT INTO property_completions (matter_id, tenant_id, updated_by_user_id) VALUES ($1,$2,$3) ON CONFLICT (matter_id) DO NOTHING`,
        [matterId, actor.tenantId, actor.sub],
      );
      const pending = input.status === 'PENDING';
      await client.query(
        `INSERT INTO property_completion_steps
           (tenant_id, matter_id, step_code, status, done_on, reference, note, evidence_document_version_id, updated_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (matter_id, step_code) DO UPDATE
           SET status = EXCLUDED.status, done_on = EXCLUDED.done_on, reference = EXCLUDED.reference, note = EXCLUDED.note,
               evidence_document_version_id = EXCLUDED.evidence_document_version_id,
               updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [
          actor.tenantId,
          matterId,
          code,
          input.status,
          input.status === 'DONE' ? input.doneOn : null,
          pending ? null : input.reference || null,
          pending ? null : input.note || null,
          pending ? null : input.evidenceDocumentVersionId ?? null,
          actor.sub,
        ],
      );

      // This step's own deadline is met (or no longer applies).
      const own = before.rows[0]?.deadline_obligation_id;
      if (own && input.status !== 'PENDING') {
        await this.closeObligation(client, actor, own, input.status === 'DONE' ? 'FULFILLED' : 'CANCELLED', `Recorded on the completion tracker`);
      }
      if (input.status === 'PENDING' && before.rows[0] && before.rows[0].status !== 'PENDING') {
        // Re-opened: put its deadline back if the step before it is still done.
        const rule = ruleFor(code);
        const trigger = rule
          ? await client.query<{ done_on: string }>(
              `SELECT to_char(done_on,'YYYY-MM-DD') AS done_on FROM property_completion_steps
                WHERE matter_id = $1 AND step_code = $2 AND status = 'DONE'`,
              [matterId, rule.after],
            )
          : null;
        if (own) {
          await client.query('UPDATE property_completion_steps SET deadline_obligation_id = NULL WHERE matter_id = $1 AND step_code = $2', [matterId, code]);
        }
        if (rule && trigger?.rows[0]) await this.setDeadline(client, actor, m, code, trigger.rows[0].done_on);
      }

      if (input.status === 'DONE' && before.rows[0]?.status !== 'DONE') {
        const st = await this.settings(client, matterId);
        if (st.shareWithClient) {
          const label = COMPLETION_STEPS.find((x) => x.code === code)!.clientLabel;
          await queueAutomaticUpdate(client, {
            tenantId: actor.tenantId,
            matterId,
            kind: 'COMPLETION_STEP',
            body: `Progress on your property: ${label} (${formatLagosDate(new Date(`${input.doneOn}T12:00:00+01:00`))}).`,
            audienceRoles: st.visibleToPartyRoles,
          });
        }
      }

      // Starting (or stopping) the clock on the next step.
      const started: Array<{ step: CompletionStepCode; dueDate: string; title: string }> = [];
      for (const rule of COMPLETION_DEADLINES.filter((r) => r.after === code)) {
        if (input.status === 'DONE') {
          const d = await this.setDeadline(client, actor, m, rule.step, input.doneOn!);
          if (d) started.push(d);
        } else {
          const next = await client.query<{ status: CompletionStepStatus; deadline_obligation_id: string | null }>(
            'SELECT status, deadline_obligation_id FROM property_completion_steps WHERE matter_id = $1 AND step_code = $2',
            [matterId, rule.step],
          );
          const n = next.rows[0];
          if (n?.status === 'PENDING' && n.deadline_obligation_id) {
            await this.closeObligation(client, actor, n.deadline_obligation_id, 'CANCELLED', `${COMPLETION_STEPS.find((s) => s.code === code)!.label} was reopened`);
            await client.query('UPDATE property_completion_steps SET deadline_obligation_id = NULL WHERE matter_id = $1 AND step_code = $2', [matterId, rule.step]);
          }
        }
      }

      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'PROPERTY_STEP_RECORDED',
        entityType: 'property_completion_step',
        entityId: matterId,
        payload: { step: code, status: input.status, doneOn: input.doneOn ?? null, reference: input.reference ?? null, deadlinesStarted: started },
      });
      return { step: code, status: input.status, deadlinesStarted: started };
    });
  }

  async updateSettings(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CompletionSettingsSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      await client.query(
        `INSERT INTO property_completions (matter_id, tenant_id, share_with_client, target_completion_date, visible_to_party_roles, updated_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (matter_id) DO UPDATE SET share_with_client = EXCLUDED.share_with_client,
           target_completion_date = EXCLUDED.target_completion_date, visible_to_party_roles = EXCLUDED.visible_to_party_roles,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [matterId, actor.tenantId, input.shareWithClient, input.targetCompletionDate ?? null, input.visibleToPartyRoles, actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'PROPERTY_TRACKER_SETTINGS',
        entityType: 'property_completion',
        entityId: matterId,
        payload: { shareWithClient: input.shareWithClient, targetCompletionDate: input.targetCompletionDate ?? null, roles: input.visibleToPartyRoles },
      });
      return this.settings(client, matterId);
    });
  }

  /** Every open property matter the user can see, with where it stands. */
  async pipeline(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const matters = await client.query<{
        id: string;
        reference_code: string;
        title: string;
        status: string;
        property_address: string | null;
        target_completion_date: string | null;
        created_at: Date;
      }>(
        `SELECT m.id, m.reference_code, m.title, m.status, p.property_address,
                to_char(pc.target_completion_date, 'YYYY-MM-DD') AS target_completion_date, m.created_at
           FROM matters m
           LEFT JOIN property_transactions p ON p.matter_id = m.id
           LEFT JOIN property_completions pc ON pc.matter_id = m.id
          WHERE (m.module = 'PROPERTY' OR p.matter_id IS NOT NULL)
            AND m.status IN ('INTAKE','ACTIVE','ON_HOLD')
          ORDER BY m.created_at DESC
          LIMIT 500`,
      );
      const ids = matters.rows.map((r) => r.id);
      const steps = ids.length
        ? (await client.query<StepRow & { matter_id: string }>(`${STEP_SQL.replace('SELECT ', 'SELECT s.matter_id, ')} WHERE s.matter_id = ANY($1::uuid[])`, [ids])).rows
        : [];
      const today = lagosToday();
      const rows = matters.rows.map((m) => {
        const mine = steps.filter((s) => s.matter_id === m.id);
        const v = this.view(mine);
        const lastDone = mine
          .filter((s) => s.status === 'DONE' && s.done_on)
          .map((s) => s.done_on!)
          .sort()
          .pop();
        const deadlines = v.steps.filter((s) => s.deadline).map((s) => ({ step: s.code, label: s.label, ...s.deadline! }));
        deadlines.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
        const since = lastDone ?? m.created_at.toISOString().slice(0, 10);
        const idleDays = Math.max(0, Math.round((Date.parse(today) - Date.parse(since)) / 86_400_000));
        return {
          matterId: m.id,
          reference: m.reference_code,
          title: m.title,
          address: m.property_address,
          matterStatus: m.status,
          current: v.current,
          currentLabel: v.current ? COMPLETION_STEPS.find((s) => s.code === v.current)!.label : 'Complete',
          progress: v.progress,
          lastStepOn: lastDone ?? null,
          idleDays,
          nextDeadline: deadlines[0] ?? null,
          targetCompletionDate: m.target_completion_date,
        };
      });
      const byStep = COMPLETION_STEPS.map((s) => ({
        code: s.code,
        label: s.label,
        count: rows.filter((r) => r.current === s.code).length,
      }));
      return {
        matters: rows,
        byStep,
        complete: rows.filter((r) => r.current === null).length,
        overdue: rows.filter((r) => r.nextDeadline?.overdue).length,
        stalled: rows.filter((r) => r.current && r.idleDays >= 30).length,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Client portal: progress only, never the firm's notes or references
  // -------------------------------------------------------------------------

  async portalView(portal: PortalClaims, matterId: string) {
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const shared = await client.query<{ target_completion_date: string | null }>(
        `SELECT to_char(target_completion_date, 'YYYY-MM-DD') AS target_completion_date FROM property_completions WHERE matter_id = $1`,
        [matterId],
      );
      const r = await client.query<{ step_code: CompletionStepCode; status: CompletionStepStatus; done_on: string | null }>(
        `SELECT step_code, status, to_char(done_on, 'YYYY-MM-DD') AS done_on FROM property_completion_steps WHERE matter_id = $1`,
        [matterId],
      );
      if (!shared.rows[0] && !r.rows.length) return { shared: false as const };
      const byCode = new Map(r.rows.map((x) => [x.step_code, x]));
      const statuses = Object.fromEntries(r.rows.map((x) => [x.step_code, x.status])) as Partial<Record<CompletionStepCode, CompletionStepStatus>>;
      return {
        shared: true as const,
        current: currentCompletionStep(statuses),
        progress: completionProgress(statuses),
        targetCompletionDate: shared.rows[0]?.target_completion_date ?? null,
        steps: COMPLETION_STEPS.filter((s) => byCode.get(s.code)?.status !== 'NOT_NEEDED').map((s) => ({
          code: s.code,
          label: s.clientLabel,
          status: (byCode.get(s.code)?.status ?? 'PENDING') as CompletionStepStatus,
          doneOn: byCode.get(s.code)?.done_on ?? null,
        })),
      };
    });
  }
}

@Controller('api/v1')
export class PropertyCompletionController {
  constructor(private readonly svc: PropertyCompletionService) {}

  @Get('property/pipeline')
  @RequirePermissions('matter:read')
  pipeline(@CurrentWorkspaceUser() actor: WorkspaceClaims) {
    return this.svc.pipeline(actor);
  }

  @Get('matters/:matterId/completion')
  @RequirePermissions('matter:read')
  get(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.forMatter(actor, matterId);
  }

  @Post('matters/:matterId/completion/steps/:code')
  @HttpCode(200)
  @RequirePermissions('matter:update', 'obligation:manage')
  record(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    return this.svc.recordStep(actor, matterId, code, body);
  }

  @Post('matters/:matterId/completion/settings')
  @HttpCode(200)
  @RequirePermissions('matter:update')
  settings(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.svc.updateSettings(actor, matterId, body);
  }
}

@PortalOnly()
@Controller('api/v1/portal')
export class PortalPropertyCompletionController {
  constructor(private readonly svc: PropertyCompletionService) {}

  @Get('matters/:matterId/completion')
  view(@CurrentPortalUser() user: PortalClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.portalView(user, matterId);
  }
}

@Module({
  controllers: [PropertyCompletionController, PortalPropertyCompletionController],
  providers: [PropertyCompletionService],
})
export class PropertyCompletionModule {}
