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
  Patch,
  Post,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AGM_BASIS,
  ANNUAL_RETURN_BASIS,
  AddCacFilingSchema,
  AddCacPersonSchema,
  CAC_EVENT_DEADLINES,
  CAC_FILING_LABELS,
  CAC_PERSON_ROLE_LABELS,
  CAC_ROLES_FOR,
  CeaseCacPersonSchema,
  CreateCacEntitySchema,
  UpdateCacEntitySchema,
  UpdateCacFilingSchema,
  addDaysToIso,
  anniversaryIn,
  firstAnnualReturnYear,
  formatCacNumber,
  isCompany,
  nextAgmDue,
  type CacEntityType,
  type CacFilingType,
  type CacPersonRole,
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
  formatLagosDate,
  scheduleObligationReminders,
} from '../obligations/reminder-schedule.js';
import { lagosToday } from '../court/court.module.js';
import { queueAutomaticUpdate } from '../client-updates/client-updates.module.js';

/**
 * CAC secretarial. Each company, business name or incorporated trustees sits
 * on a client matter, with its statutory registers (directors, secretary,
 * members, persons with significant control) and the filings it owes. Every
 * filing that is due is also an obligation, so reminders and the firm's
 * deadline register cover company work the same way as everything else.
 */

const REMINDER_DAYS = [30, 14, 7, 1];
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
  status: string;
  is_restricted: boolean;
  created_by_user_id: string;
}

interface EntityRow {
  id: string;
  matter_id: string;
  entity_type: CacEntityType;
  name: string;
  registration_number: string;
  registered_on: string;
  registered_address: string;
  agm_exempt: boolean;
  last_agm_on: string | null;
  share_with_client: boolean;
  status: 'ACTIVE' | 'STRUCK_OFF' | 'WOUND_UP';
  created_at: Date;
}

interface PersonRow {
  id: string;
  entity_id: string;
  role: CacPersonRole;
  full_name: string;
  nationality: string | null;
  address: string | null;
  appointed_on: string;
  ceased_on: string | null;
  cease_reason: string | null;
  shares_held: string | null;
  share_class: string | null;
  control_nature: string | null;
  control_percent: string | null;
}

interface FilingRow {
  id: string;
  entity_id: string;
  matter_id: string;
  filing_type: CacFilingType;
  title: string;
  period_year: number | null;
  basis: string | null;
  due_date: string;
  status: 'DUE' | 'FILED' | 'NOT_NEEDED';
  filed_on: string | null;
  cac_reference: string | null;
  note: string | null;
  evidence_document_version_id: string | null;
  evidence_title: string | null;
  obligation_id: string | null;
}

const ENTITY_SQL = `SELECT id, matter_id, entity_type, name, registration_number, to_char(registered_on,'YYYY-MM-DD') AS registered_on,
  registered_address, agm_exempt, to_char(last_agm_on,'YYYY-MM-DD') AS last_agm_on, share_with_client, status, created_at FROM cac_entities`;
const PERSON_SQL = `SELECT id, entity_id, role, full_name, nationality, address, to_char(appointed_on,'YYYY-MM-DD') AS appointed_on,
  to_char(ceased_on,'YYYY-MM-DD') AS ceased_on, cease_reason, shares_held, share_class, control_nature, control_percent FROM cac_people`;
const FILING_SQL = `SELECT f.id, f.entity_id, f.matter_id, f.filing_type, f.title, f.period_year, f.basis, to_char(f.due_date,'YYYY-MM-DD') AS due_date,
  f.status, to_char(f.filed_on,'YYYY-MM-DD') AS filed_on, f.cac_reference, f.note, f.evidence_document_version_id, d.title AS evidence_title,
  f.obligation_id
  FROM cac_filings f
  LEFT JOIN document_versions v ON v.id = f.evidence_document_version_id
  LEFT JOIN documents d ON d.id = v.document_id`;

/** Which filing a change on the register calls for. */
function filingForChange(role: CacPersonRole, leaving: boolean): CacFilingType | null {
  switch (role) {
    case 'DIRECTOR':
      return 'CHANGE_OF_DIRECTORS';
    case 'SECRETARY':
      return 'CHANGE_OF_SECRETARY';
    case 'SHAREHOLDER':
      return leaving ? 'TRANSFER_OF_SHARES' : 'ALLOTMENT_OF_SHARES';
    case 'PSC':
      return 'PSC_NOTICE';
    case 'PROPRIETOR':
    case 'PARTNER':
      return 'CHANGE_OF_PARTNERS';
    case 'TRUSTEE':
      return 'CHANGE_OF_TRUSTEES';
  }
}

const entityView = (e: EntityRow) => ({
  id: e.id,
  matterId: e.matter_id,
  entityType: e.entity_type,
  name: e.name,
  registrationNumber: formatCacNumber(e.entity_type, e.registration_number),
  registeredOn: e.registered_on,
  registeredAddress: e.registered_address,
  agmExempt: e.agm_exempt,
  shareWithClient: e.share_with_client,
  status: e.status,
});

const personView = (p: PersonRow) => ({
  id: p.id,
  role: p.role,
  roleLabel: CAC_PERSON_ROLE_LABELS[p.role],
  fullName: p.full_name,
  nationality: p.nationality,
  address: p.address,
  appointedOn: p.appointed_on,
  ceasedOn: p.ceased_on,
  ceaseReason: p.cease_reason,
  sharesHeld: p.shares_held === null ? null : Number(p.shares_held),
  shareClass: p.share_class,
  controlNature: p.control_nature,
  controlPercent: p.control_percent === null ? null : Number(p.control_percent),
});

function filingView(f: FilingRow, today = lagosToday()) {
  return {
    id: f.id,
    entityId: f.entity_id,
    filingType: f.filing_type,
    title: f.title,
    periodYear: f.period_year,
    basis: f.basis,
    dueDate: f.due_date,
    status: f.status,
    overdue: f.status === 'DUE' && f.due_date < today,
    filedOn: f.filed_on,
    cacReference: f.cac_reference,
    note: f.note,
    evidence: f.evidence_document_version_id ? { versionId: f.evidence_document_version_id, title: f.evidence_title ?? 'Document' } : null,
  };
}

@Injectable()
export class CacService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  private async matter(client: PoolClient, matterId: string): Promise<MatterRow> {
    const r = await client.query<MatterRow>(
      'SELECT id, reference_code, title, status, is_restricted, created_by_user_id FROM matters WHERE id = $1',
      [matterId],
    );
    if (!r.rows[0]) throw new NotFoundException('Matter not found.');
    return r.rows[0];
  }

  private async entity(client: PoolClient, matterId: string, entityId: string, lock = false): Promise<EntityRow> {
    const r = await client.query<EntityRow>(`${ENTITY_SQL} WHERE id = $1 AND matter_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [entityId, matterId]);
    if (!r.rows[0]) throw new NotFoundException('Company not found on this matter.');
    return r.rows[0];
  }

  private async responsible(client: PoolClient, actor: WorkspaceClaims, m: MatterRow): Promise<string> {
    try {
      await assertEligibleResponsible(client, actor.tenantId, m, actor.sub);
      return actor.sub;
    } catch {
      return m.created_by_user_id;
    }
  }

  private async obligationFor(
    client: PoolClient,
    actor: WorkspaceClaims,
    m: MatterRow,
    e: EntityRow,
    title: string,
    basis: string | null,
    dueDate: string,
  ): Promise<string> {
    const due = new Date(`${dueDate}T${DUE_TIME}:00+01:00`);
    const responsible = await this.responsible(client, actor, m);
    const fullTitle = `CAC: ${title} for ${e.name}`;
    const ob = await client.query<{ id: string }>(
      `INSERT INTO obligations (tenant_id, matter_id, title, description, obligation_type, due_date, status,
                                reminder_channels, reminder_offsets_days, responsible_user_id, verified_human_origin, created_by_user_id)
       VALUES ($1,$2,$3,$4,'FILING',$5::timestamptz,$6,ARRAY['EMAIL']::text[],$7,$8,true,$9) RETURNING id`,
      [
        actor.tenantId,
        m.id,
        fullTitle,
        `${formatCacNumber(e.entity_type, e.registration_number)}. ${basis ?? ''}`.trim(),
        due.toISOString(),
        due.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
        REMINDER_DAYS,
        responsible,
        actor.sub,
      ],
    );
    const id = ob.rows[0]!.id;
    await scheduleObligationReminders(client, {
      tenantId: actor.tenantId,
      matterId: m.id,
      matterReference: m.reference_code,
      obligationId: id,
      title: fullTitle,
      dueDate: due,
      channels: ['EMAIL'],
      offsetsDays: REMINDER_DAYS,
      recipientUserId: responsible,
    });
    return id;
  }

  private async closeObligation(client: PoolClient, actor: WorkspaceClaims, obligationId: string | null, status: 'FULFILLED' | 'CANCELLED', note: string) {
    if (!obligationId) return;
    await client.query(
      `UPDATE obligations SET status = $1, status_note = $2, updated_at = now(),
              fulfilled_at = CASE WHEN $1 = 'FULFILLED' THEN now() ELSE fulfilled_at END,
              fulfilled_by_user_id = CASE WHEN $1 = 'FULFILLED' THEN $3::uuid ELSE fulfilled_by_user_id END
        WHERE id = $4 AND status IN ('ACTIVE','OVERDUE')`,
      [status, note, actor.sub, obligationId],
    );
    await cancelPendingReminders(client, obligationId, status === 'FULFILLED' ? 'CAC_FILED' : 'CAC_NOT_NEEDED');
  }

  /** Adds a filing (and its obligation). Yearly filings already on file are skipped. */
  private async addFiling(
    client: PoolClient,
    actor: WorkspaceClaims,
    m: MatterRow,
    e: EntityRow,
    f: { type: CacFilingType; title: string; periodYear?: number | null; basis: string | null; dueDate: string; personId?: string | null; note?: string },
  ): Promise<{ id: string; title: string; dueDate: string } | null> {
    if (f.periodYear) {
      const exists = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM cac_filings WHERE entity_id = $1 AND filing_type = $2 AND period_year = $3 FOR UPDATE',
        [e.id, f.type, f.periodYear],
      );
      const prior = exists.rows[0];
      if (prior && prior.status !== 'NOT_NEEDED') return null;
      if (prior) {
        // Set aside earlier (e.g. AGMs switched off, then on again): owed once more.
        const obligationId = await this.obligationFor(client, actor, m, e, f.title, f.basis, f.dueDate);
        await client.query(
          `UPDATE cac_filings SET status = 'DUE', title = $1, basis = $2, due_date = $3::date, note = NULL, filed_on = NULL,
                  cac_reference = NULL, evidence_document_version_id = NULL, obligation_id = $4, updated_at = now() WHERE id = $5`,
          [f.title, f.basis, f.dueDate, obligationId, prior.id],
        );
        return { id: prior.id, title: f.title, dueDate: f.dueDate };
      }
    }
    const obligationId = await this.obligationFor(client, actor, m, e, f.title, f.basis, f.dueDate);
    const r = await client.query<{ id: string }>(
      `INSERT INTO cac_filings (tenant_id, matter_id, entity_id, filing_type, title, period_year, basis, due_date, note,
                                triggered_by_person_id, obligation_id, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12) RETURNING id`,
      [actor.tenantId, m.id, e.id, f.type, f.title, f.periodYear ?? null, f.basis, f.dueDate, f.note ?? null, f.personId ?? null, obligationId, actor.sub],
    );
    return { id: r.rows[0]!.id, title: f.title, dueDate: f.dueDate };
  }

  private annualReturn(e: EntityRow, year: number) {
    return {
      type: 'ANNUAL_RETURN' as const,
      title: `Annual return ${year}`,
      periodYear: year,
      basis: ANNUAL_RETURN_BASIS,
      dueDate: anniversaryIn(e.registered_on, year),
    };
  }

  private agm(dueDate: string) {
    return { type: 'AGM' as const, title: `Annual general meeting (by ${dueDate.slice(0, 4)})`, periodYear: Number(dueDate.slice(0, 4)), basis: AGM_BASIS, dueDate };
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async forMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      const entities = await client.query<EntityRow>(`${ENTITY_SQL} WHERE matter_id = $1 ORDER BY name`, [matterId]);
      const people = await client.query<PersonRow>(`${PERSON_SQL} WHERE matter_id = $1 ORDER BY role, ceased_on NULLS FIRST, appointed_on`, [matterId]);
      const filings = await client.query<FilingRow>(`${FILING_SQL} WHERE f.matter_id = $1 ORDER BY f.due_date`, [matterId]);
      const docs = await client.query<{ version_id: string; title: string }>(
        `SELECT v.id AS version_id, d.title FROM documents d
           JOIN document_versions v ON v.document_id = d.id AND v.version_no = d.current_version_no
          WHERE d.matter_id = $1 ORDER BY d.title`,
        [matterId],
      );
      const today = lagosToday();
      return {
        entities: entities.rows.map((e) => {
          const mine = people.rows.filter((p) => p.entity_id === e.id).map(personView);
          const shares = mine.filter((p) => p.role === 'SHAREHOLDER' && !p.ceasedOn).reduce((s, p) => s + (p.sharesHeld ?? 0), 0);
          return {
            ...entityView(e),
            people: mine,
            sharesIssued: shares,
            filings: filings.rows.filter((f) => f.entity_id === e.id).map((f) => filingView(f, today)),
          };
        }),
        documents: docs.rows.map((d) => ({ versionId: d.version_id, title: d.title })),
      };
    });
  }

  /** Every filing the firm is tracking, for the CAC calendar. */
  async overview(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const today = lagosToday();
      const horizon = addDaysToIso(today, 90);
      const entities = await client.query<EntityRow & { reference_code: string; matter_title: string }>(
        `SELECT e.id, e.matter_id, e.entity_type, e.name, e.registration_number, to_char(e.registered_on,'YYYY-MM-DD') AS registered_on,
                e.registered_address, e.agm_exempt, to_char(e.last_agm_on,'YYYY-MM-DD') AS last_agm_on, e.share_with_client, e.status, e.created_at, m.reference_code, m.title AS matter_title
           FROM cac_entities e JOIN matters m ON m.id = e.matter_id
          ORDER BY e.name LIMIT 1000`,
      );
      const filings = await client.query<FilingRow>(
        `${FILING_SQL} WHERE f.status = 'DUE' AND f.due_date <= $1::date ORDER BY f.due_date LIMIT 1000`,
        [horizon],
      );
      const byEntity = new Map(entities.rows.map((e) => [e.id, e]));
      const upcoming = filings.rows
        .filter((f) => byEntity.has(f.entity_id))
        .map((f) => {
          const e = byEntity.get(f.entity_id)!;
          return { ...filingView(f, today), entityName: e.name, registrationNumber: formatCacNumber(e.entity_type, e.registration_number), matterId: e.matter_id };
        });
      const next = await client.query<{ entity_id: string; due_date: string; title: string; n_overdue: number }>(
        `SELECT DISTINCT ON (entity_id) entity_id, to_char(due_date,'YYYY-MM-DD') AS due_date, title,
                (SELECT count(*)::int FROM cac_filings x WHERE x.entity_id = f.entity_id AND x.status = 'DUE' AND x.due_date < $1::date) AS n_overdue
           FROM cac_filings f WHERE status = 'DUE' ORDER BY entity_id, due_date`,
        [today],
      );
      const nextBy = new Map(next.rows.map((r) => [r.entity_id, r]));
      return {
        today,
        overdue: upcoming.filter((f) => f.overdue).length,
        dueIn30: upcoming.filter((f) => !f.overdue && f.dueDate <= addDaysToIso(today, 30)).length,
        upcoming,
        entities: entities.rows.map((e) => ({
          ...entityView(e),
          matterReference: e.reference_code,
          matterTitle: e.matter_title,
          nextFiling: nextBy.get(e.id) ? { title: nextBy.get(e.id)!.title, dueDate: nextBy.get(e.id)!.due_date } : null,
          overdueCount: nextBy.get(e.id)?.n_overdue ?? 0,
        })),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  async createEntity(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CreateCacEntitySchema, raw);
    const today = lagosToday();
    if (input.registeredOn > today) throw new BadRequestException('registeredOn: cannot be in the future.');
    if (input.lastAgmOn && (input.lastAgmOn > today || input.lastAgmOn < input.registeredOn)) {
      throw new BadRequestException('lastAgmOn: must be between registration and today.');
    }
    const thisYear = Number(today.slice(0, 4));
    if (input.lastAnnualReturnYear && (input.lastAnnualReturnYear > thisYear || input.lastAnnualReturnYear < Number(input.registeredOn.slice(0, 4)))) {
      throw new BadRequestException('lastAnnualReturnYear: must be between the year of registration and this year.');
    }
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      if (m.status === 'ARCHIVED') throw new ConflictException('This matter is archived.');
      const dup = await client.query<{ name: string }>(
        'SELECT name FROM cac_entities WHERE tenant_id = $1 AND entity_type = $2 AND registration_number = $3',
        [actor.tenantId, input.entityType, input.registrationNumber],
      );
      if (dup.rows[0]) throw new ConflictException(`${formatCacNumber(input.entityType, input.registrationNumber)} is already on file as ${dup.rows[0].name}.`);
      const r = await client.query<EntityRow>(
        `INSERT INTO cac_entities (tenant_id, matter_id, entity_type, name, registration_number, registered_on, registered_address,
                                   agm_exempt, share_with_client, created_by_user_id, last_agm_on)
         VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10,$11::date)
         RETURNING id, matter_id, entity_type, name, registration_number, to_char(registered_on,'YYYY-MM-DD') AS registered_on,
                   registered_address, agm_exempt, to_char(last_agm_on,'YYYY-MM-DD') AS last_agm_on, share_with_client, status, created_at`,
        [
          actor.tenantId,
          matterId,
          input.entityType,
          input.name,
          input.registrationNumber,
          input.registeredOn,
          input.registeredAddress,
          isCompany(input.entityType) ? input.agmExempt : true,
          input.shareWithClient,
          actor.sub,
          input.lastAgmOn ?? null,
        ],
      );
      const e = r.rows[0]!;
      const scheduled: Array<{ title: string; dueDate: string }> = [];
      // Annual return: the year after the last one filed; with no history, this year's (or the first one owed).
      const year = Math.max(
        firstAnnualReturnYear(e.registered_on),
        input.lastAnnualReturnYear ? input.lastAnnualReturnYear + 1 : thisYear,
      );
      const ar = await this.addFiling(client, actor, m, e, this.annualReturn(e, year));
      if (ar) scheduled.push(ar);
      if (isCompany(e.entity_type) && !e.agm_exempt) {
        const agm = await this.addFiling(client, actor, m, e, this.agm(nextAgmDue(e.registered_on, e.last_agm_on)));
        if (agm) scheduled.push(agm);
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_ENTITY_ADDED',
        entityType: 'cac_entity',
        entityId: e.id,
        payload: { name: e.name, number: formatCacNumber(e.entity_type, e.registration_number), scheduled },
      });
      return { id: e.id, scheduled };
    });
  }

  async updateEntity(actor: WorkspaceClaims, matterId: string, entityId: string, raw: unknown) {
    const input = parseOrThrow(UpdateCacEntitySchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const e = await this.entity(client, matterId, entityId, true);
      const scheduled: Array<{ title: string; dueDate: string }> = [];
      if (input.registeredAddress && input.registeredAddress !== e.registered_address) {
        if (!input.addressChangedOn) throw new BadRequestException('addressChangedOn: when did the registered address change?');
        if (input.addressChangedOn > lagosToday()) throw new BadRequestException('addressChangedOn: cannot be in the future.');
        const rule = CAC_EVENT_DEADLINES.REGISTERED_ADDRESS!;
        const f = await this.addFiling(client, actor, m, e, {
          type: 'REGISTERED_ADDRESS',
          title: CAC_FILING_LABELS.REGISTERED_ADDRESS,
          basis: rule.basis,
          dueDate: addDaysToIso(input.addressChangedOn, rule.days),
          note: `New address: ${input.registeredAddress}`,
        });
        if (f) scheduled.push(f);
      }
      if (input.agmExempt === false && !isCompany(e.entity_type)) throw new BadRequestException('Only companies hold AGMs.');
      await client.query(
        `UPDATE cac_entities SET registered_address = coalesce($1, registered_address), agm_exempt = coalesce($2, agm_exempt),
                share_with_client = coalesce($3, share_with_client), status = coalesce($4, status), updated_at = now()
          WHERE id = $5`,
        [input.registeredAddress ?? null, input.agmExempt ?? null, input.shareWithClient ?? null, input.status ?? null, entityId],
      );
      // An AGM is now owed, or no longer.
      if (input.agmExempt !== undefined && input.agmExempt !== e.agm_exempt) {
        const open = await client.query<{ id: string; obligation_id: string | null }>(
          `SELECT id, obligation_id FROM cac_filings WHERE entity_id = $1 AND filing_type = 'AGM' AND status = 'DUE'`,
          [entityId],
        );
        if (input.agmExempt) {
          for (const f of open.rows) await this.markNotNeeded(client, actor, f.id, f.obligation_id, 'Company no longer needs to hold an AGM');
        } else if (!open.rowCount) {
          const f = await this.addFiling(client, actor, m, e, this.agm(nextAgmDue(e.registered_on, e.last_agm_on)));
          if (f) scheduled.push(f);
        }
      }
      // A company struck off or wound up owes nothing more.
      if (input.status && input.status !== 'ACTIVE' && e.status === 'ACTIVE') {
        const open = await client.query<{ id: string; obligation_id: string | null }>(
          `SELECT id, obligation_id FROM cac_filings WHERE entity_id = $1 AND status = 'DUE'`,
          [entityId],
        );
        for (const f of open.rows) await this.markNotNeeded(client, actor, f.id, f.obligation_id, `Entity ${input.status === 'STRUCK_OFF' ? 'struck off' : 'wound up'}`);
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_ENTITY_UPDATED',
        entityType: 'cac_entity',
        entityId,
        payload: { ...input, scheduled },
      });
      return { id: entityId, scheduled };
    });
  }

  private async markNotNeeded(client: PoolClient, actor: WorkspaceClaims, filingId: string, obligationId: string | null, note: string) {
    await client.query(`UPDATE cac_filings SET status = 'NOT_NEEDED', note = $1, updated_at = now() WHERE id = $2`, [note, filingId]);
    await this.closeObligation(client, actor, obligationId, 'CANCELLED', note);
  }

  async addPerson(actor: WorkspaceClaims, matterId: string, entityId: string, raw: unknown) {
    const input = parseOrThrow(AddCacPersonSchema, raw);
    if (input.appointedOn > lagosToday()) throw new BadRequestException('appointedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const e = await this.entity(client, matterId, entityId, true);
      if (!CAC_ROLES_FOR[e.entity_type].includes(input.role)) {
        throw new BadRequestException(`A ${e.entity_type.toLowerCase().replace(/_/g, ' ')} has no ${CAC_PERSON_ROLE_LABELS[input.role].toLowerCase()}.`);
      }
      if (input.appointedOn < e.registered_on) throw new BadRequestException('appointedOn: before the entity was registered.');
      if (input.role === 'SECRETARY') {
        const cur = await client.query(`SELECT 1 FROM cac_people WHERE entity_id = $1 AND role = 'SECRETARY' AND ceased_on IS NULL`, [entityId]);
        if (cur.rowCount) throw new ConflictException('This company already has a secretary. Record when they left first.');
      }
      const r = await client.query<{ id: string }>(
        `INSERT INTO cac_people (tenant_id, matter_id, entity_id, role, full_name, nationality, address, appointed_on, shares_held,
                                 share_class, control_nature, control_percent, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          entityId,
          input.role,
          input.fullName,
          input.nationality ?? null,
          input.address ?? null,
          input.appointedOn,
          input.role === 'SHAREHOLDER' ? input.sharesHeld : null,
          input.role === 'SHAREHOLDER' ? input.shareClass ?? 'Ordinary' : null,
          input.role === 'PSC' ? input.controlNature : null,
          input.role === 'PSC' ? input.controlPercent ?? null : null,
          actor.sub,
        ],
      );
      const personId = r.rows[0]!.id;
      // People on the register from registration were filed with the incorporation itself.
      let filing: { id: string; title: string; dueDate: string } | null = null;
      if (input.notifyCac && input.appointedOn > e.registered_on) {
        filing = await this.changeFiling(client, actor, m, e, input.role, false, input.fullName, input.appointedOn, personId);
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_REGISTER_ENTRY_ADDED',
        entityType: 'cac_entity',
        entityId,
        payload: { personId, role: input.role, name: input.fullName, appointedOn: input.appointedOn, sharesHeld: input.sharesHeld ?? null, filing },
      });
      return { id: personId, filing };
    });
  }

  private async changeFiling(
    client: PoolClient,
    actor: WorkspaceClaims,
    m: MatterRow,
    e: EntityRow,
    role: CacPersonRole,
    leaving: boolean,
    name: string,
    on: string,
    personId: string,
  ) {
    const type = filingForChange(role, leaving);
    if (!type) return null;
    const rule = CAC_EVENT_DEADLINES[type];
    if (!rule) return null;
    const what = leaving ? `${name} left as ${CAC_PERSON_ROLE_LABELS[role].toLowerCase()}` : `${name} became ${CAC_PERSON_ROLE_LABELS[role].toLowerCase()}`;
    return this.addFiling(client, actor, m, e, {
      type,
      title: `${CAC_FILING_LABELS[type]}: ${what}`,
      basis: rule.basis,
      dueDate: addDaysToIso(on, rule.days),
      personId,
    });
  }

  async ceasePerson(actor: WorkspaceClaims, matterId: string, entityId: string, personId: string, raw: unknown) {
    const input = parseOrThrow(CeaseCacPersonSchema, raw);
    if (input.ceasedOn > lagosToday()) throw new BadRequestException('ceasedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const e = await this.entity(client, matterId, entityId, true);
      const r = await client.query<PersonRow>(`${PERSON_SQL} WHERE id = $1 AND entity_id = $2 FOR UPDATE`, [personId, entityId]);
      const p = r.rows[0];
      if (!p) throw new NotFoundException('Not on this register.');
      if (p.ceased_on) throw new ConflictException('Already recorded as having left.');
      if (input.ceasedOn < p.appointed_on) throw new BadRequestException('ceasedOn: before they were appointed.');
      if (p.role === 'DIRECTOR' && isCompany(e.entity_type)) {
        const left = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM cac_people WHERE entity_id = $1 AND role = 'DIRECTOR' AND ceased_on IS NULL AND id <> $2`,
          [entityId, personId],
        );
        const min = e.entity_type === 'PRIVATE_COMPANY' ? 1 : 2;
        if (left.rows[0]!.n < min) {
          throw new ConflictException(`A ${e.entity_type === 'PRIVATE_COMPANY' ? 'private company needs at least one director' : 'public company needs at least two directors'}. Add the new director first.`);
        }
      }
      await client.query(`UPDATE cac_people SET ceased_on = $1::date, cease_reason = $2 WHERE id = $3`, [input.ceasedOn, input.reason, personId]);
      const filing = input.notifyCac ? await this.changeFiling(client, actor, m, e, p.role, true, p.full_name, input.ceasedOn, personId) : null;
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_REGISTER_ENTRY_CEASED',
        entityType: 'cac_entity',
        entityId,
        payload: { personId, role: p.role, name: p.full_name, ceasedOn: input.ceasedOn, reason: input.reason, filing },
      });
      return { id: personId, filing };
    });
  }

  async createFiling(actor: WorkspaceClaims, matterId: string, entityId: string, raw: unknown) {
    const input = parseOrThrow(AddCacFilingSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const e = await this.entity(client, matterId, entityId, true);
      if (input.filingType === 'ANNUAL_RETURN' || input.filingType === 'AGM') {
        throw new BadRequestException('Annual returns and AGMs are scheduled automatically.');
      }
      const f = await this.addFiling(client, actor, m, e, {
        type: input.filingType,
        title: input.title ?? CAC_FILING_LABELS[input.filingType],
        basis: CAC_EVENT_DEADLINES[input.filingType]?.basis ?? null,
        dueDate: input.dueDate,
        note: input.note,
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_FILING_ADDED',
        entityType: 'cac_filing',
        entityId: f!.id,
        payload: { type: input.filingType, dueDate: input.dueDate },
      });
      return f;
    });
  }

  async updateFiling(actor: WorkspaceClaims, matterId: string, filingId: string, raw: unknown) {
    const input = parseOrThrow(UpdateCacFilingSchema, raw);
    const today = lagosToday();
    if (input.filedOn && input.filedOn > today) throw new BadRequestException('filedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const res = await client.query<FilingRow>(`${FILING_SQL} WHERE f.id = $1 AND f.matter_id = $2 FOR UPDATE OF f`, [filingId, matterId]);
      const f = res.rows[0];
      if (!f) throw new NotFoundException('Filing not found.');
      const e = await this.entity(client, matterId, f.entity_id, true);
      if (input.evidenceDocumentVersionId) {
        const ok = await client.query('SELECT 1 FROM document_versions WHERE id = $1 AND matter_id = $2', [input.evidenceDocumentVersionId, matterId]);
        if (!ok.rowCount) throw new BadRequestException('evidenceDocumentVersionId: not a document on this matter.');
      }
      const scheduled: Array<{ title: string; dueDate: string }> = [];

      if (input.status === 'DUE') {
        const dueDate = input.dueDate ?? f.due_date;
        let obligationId = f.obligation_id;
        if (f.status === 'DUE' && obligationId) {
          const due = new Date(`${dueDate}T${DUE_TIME}:00+01:00`);
          await client.query(`UPDATE obligations SET due_date = $1::timestamptz, status = $2, updated_at = now() WHERE id = $3`, [
            due.toISOString(),
            due.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
            obligationId,
          ]);
          const responsible = await this.responsible(client, actor, m);
          await scheduleObligationReminders(client, {
            tenantId: actor.tenantId,
            matterId,
            matterReference: m.reference_code,
            obligationId,
            title: `CAC: ${f.title} for ${e.name}`,
            dueDate: due,
            channels: ['EMAIL'],
            offsetsDays: REMINDER_DAYS,
            recipientUserId: responsible,
          });
        } else {
          // Reopened: a fresh obligation, since the old one was closed.
          obligationId = await this.obligationFor(client, actor, m, e, f.title, f.basis, dueDate);
        }
        await client.query(
          `UPDATE cac_filings SET status = 'DUE', due_date = $1::date, filed_on = NULL, cac_reference = NULL,
                  evidence_document_version_id = NULL, note = coalesce($2, note), obligation_id = $3, updated_at = now() WHERE id = $4`,
          [dueDate, input.note ?? null, obligationId, filingId],
        );
      } else if (input.status === 'FILED') {
        await client.query(
          `UPDATE cac_filings SET status = 'FILED', filed_on = $1::date, cac_reference = $2, note = coalesce($3, note),
                  evidence_document_version_id = $4, updated_at = now() WHERE id = $5`,
          [input.filedOn, input.cacReference ?? null, input.note ?? null, input.evidenceDocumentVersionId ?? null, filingId],
        );
        await this.closeObligation(client, actor, f.obligation_id, 'FULFILLED', `Filed with CAC${input.cacReference ? ` (${input.cacReference})` : ''}`);
        if (f.status === 'DUE' && e.share_with_client) {
          await queueAutomaticUpdate(client, {
            tenantId: actor.tenantId,
            matterId,
            kind: 'CAC_FILED',
            body: `${f.title} for ${e.name} was filed with the Corporate Affairs Commission on ${formatLagosDate(new Date(`${input.filedOn}T12:00:00+01:00`))}.`,
            audienceRoles: ['CLIENT'],
          });
        }
        if (f.status === 'DUE' && e.status === 'ACTIVE') {
          if (f.filing_type === 'ANNUAL_RETURN' && f.period_year) {
            const next = await this.addFiling(client, actor, m, e, this.annualReturn(e, f.period_year + 1));
            if (next) scheduled.push(next);
          }
          if (f.filing_type === 'AGM') {
            await client.query('UPDATE cac_entities SET last_agm_on = greatest(last_agm_on, $1::date), updated_at = now() WHERE id = $2', [input.filedOn, e.id]);
          }
          if (f.filing_type === 'AGM' && !e.agm_exempt) {
            const next = await this.addFiling(client, actor, m, e, this.agm(nextAgmDue(e.registered_on, input.filedOn!)));
            if (next) scheduled.push(next);
          }
        }
      } else {
        await this.markNotNeeded(client, actor, filingId, f.obligation_id, input.note!);
        if (f.status === 'DUE' && f.filing_type === 'ANNUAL_RETURN' && f.period_year && e.status === 'ACTIVE') {
          const next = await this.addFiling(client, actor, m, e, this.annualReturn(e, f.period_year + 1));
          if (next) scheduled.push(next);
        }
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CAC_FILING_UPDATED',
        entityType: 'cac_filing',
        entityId: filingId,
        payload: { status: input.status, filedOn: input.filedOn ?? null, cacReference: input.cacReference ?? null, dueDate: input.dueDate ?? null, scheduled },
      });
      return { id: filingId, status: input.status, scheduled };
    });
  }

  // -------------------------------------------------------------------------
  // Client portal: the client's own companies and where their filings stand
  // -------------------------------------------------------------------------

  async portalView(portal: PortalClaims, matterId: string) {
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const entities = await client.query<EntityRow>(`${ENTITY_SQL} WHERE matter_id = $1 ORDER BY name`, [matterId]);
      if (!entities.rowCount) return { entities: [] };
      const filings = await client.query<{ entity_id: string; title: string; due_date: string; status: string; filed_on: string | null }>(
        `SELECT entity_id, title, to_char(due_date,'YYYY-MM-DD') AS due_date, status, to_char(filed_on,'YYYY-MM-DD') AS filed_on
           FROM cac_filings WHERE matter_id = $1 AND status <> 'NOT_NEEDED' ORDER BY due_date DESC LIMIT 200`,
        [matterId],
      );
      const today = lagosToday();
      return {
        entities: entities.rows.map((e) => ({
          id: e.id,
          name: e.name,
          registrationNumber: formatCacNumber(e.entity_type, e.registration_number),
          entityType: e.entity_type,
          filings: filings.rows
            .filter((f) => f.entity_id === e.id)
            .map((f) => ({ title: f.title, dueDate: f.due_date, status: f.status, filedOn: f.filed_on, overdue: f.status === 'DUE' && f.due_date < today })),
        })),
      };
    });
  }
}

@Controller('api/v1')
export class CacController {
  constructor(private readonly svc: CacService) {}

  @Get('cac/overview')
  @RequirePermissions('matter:read')
  overview(@CurrentWorkspaceUser() actor: WorkspaceClaims) {
    return this.svc.overview(actor);
  }

  @Get('matters/:matterId/cac')
  @RequirePermissions('matter:read')
  forMatter(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.forMatter(actor, matterId);
  }

  @Post('matters/:matterId/cac/entities')
  @RequirePermissions('matter:update', 'obligation:manage')
  createEntity(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.svc.createEntity(actor, matterId, body);
  }

  @Patch('matters/:matterId/cac/entities/:entityId')
  @RequirePermissions('matter:update', 'obligation:manage')
  updateEntity(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entityId', new ParseUUIDPipe()) entityId: string,
    @Body() body: unknown,
  ) {
    return this.svc.updateEntity(actor, matterId, entityId, body);
  }

  @Post('matters/:matterId/cac/entities/:entityId/people')
  @RequirePermissions('matter:update', 'obligation:manage')
  addPerson(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entityId', new ParseUUIDPipe()) entityId: string,
    @Body() body: unknown,
  ) {
    return this.svc.addPerson(actor, matterId, entityId, body);
  }

  @Post('matters/:matterId/cac/entities/:entityId/people/:personId/cease')
  @HttpCode(200)
  @RequirePermissions('matter:update', 'obligation:manage')
  cease(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entityId', new ParseUUIDPipe()) entityId: string,
    @Param('personId', new ParseUUIDPipe()) personId: string,
    @Body() body: unknown,
  ) {
    return this.svc.ceasePerson(actor, matterId, entityId, personId, body);
  }

  @Post('matters/:matterId/cac/entities/:entityId/filings')
  @RequirePermissions('matter:update', 'obligation:manage')
  createFiling(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('entityId', new ParseUUIDPipe()) entityId: string,
    @Body() body: unknown,
  ) {
    return this.svc.createFiling(actor, matterId, entityId, body);
  }

  @Patch('matters/:matterId/cac/filings/:filingId')
  @RequirePermissions('matter:update', 'obligation:manage')
  updateFiling(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('filingId', new ParseUUIDPipe()) filingId: string,
    @Body() body: unknown,
  ) {
    return this.svc.updateFiling(actor, matterId, filingId, body);
  }
}

@PortalOnly()
@Controller('api/v1/portal')
export class PortalCacController {
  constructor(private readonly svc: CacService) {}

  @Get('matters/:matterId/cac')
  view(@CurrentPortalUser() user: PortalClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.portalView(user, matterId);
  }
}

@Module({
  controllers: [CacController, PortalCacController],
  providers: [CacService],
})
export class CacModule {}
