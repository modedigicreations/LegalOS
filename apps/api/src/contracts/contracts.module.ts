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
import { addTermToDate } from '@legalos/adapters';
import {
  CreateContractFromTemplateSchema,
  CreateContractSchema,
  CreateContractTemplateSchema,
  ExtractContractKeyTermsSchema,
  ListContractsQuerySchema,
  NewContractTemplateVersionSchema,
  ReviewContractKeyTermsSchema,
  TerminateContractSchema,
  UpdateContractSchema,
  extractTemplatePlaceholders,
  renderContractTemplate,
  type CreateContractInput,
  type ProposedContractKeyTerms,
} from '@legalos/contracts';
import { withSystemContext, withWorkspaceContext } from '@legalos/db';
import { MattersModule, MattersService } from '../matters/matters.module.js';
import {
  assertEligibleResponsible,
  cancelPendingReminders,
  scheduleObligationReminders,
} from '../obligations/reminder-schedule.js';
import {
  AuditLedgerService,
  CurrentWorkspaceUser,
  DbService,
  InfrastructureService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';

const DAY_MS = 86_400_000;
const NOTICE_ALERT_OFFSETS = [30, 7, 1];

type ContractStatus = 'DRAFT' | 'ACTIVE' | 'EXPIRED' | 'TERMINATED';

interface ContractRow {
  id: string;
  tenant_id: string;
  matter_id: string;
  title: string;
  contract_type: string;
  counterparty_name: string;
  status: ContractStatus;
  template_id: string | null;
  document_id: string | null;
  owner_user_id: string;
  effective_date: string | null;
  expiry_date: string | null;
  auto_renews: boolean;
  renewal_term_months: number | null;
  notice_period_days: number | null;
  renewal_count: number;
  contract_value_minor: string | null;
  currency: string;
  governing_law: string | null;
  alert_offsets_days: number[];
  key_terms_status: string;
  proposed_key_terms: ProposedContractKeyTerms | null;
  verified_key_terms: Record<string, unknown> | null;
  expiry_obligation_id: string | null;
  notice_obligation_id: string | null;
  status_note: string | null;
  created_by_user_id: string;
  created_at: Date;
  updated_at: Date;
}

/** Selects dates as plain YYYY-MM-DD strings. */
const CONTRACT_COLUMNS = `c.*, to_char(c.effective_date, 'YYYY-MM-DD') AS effective_date,
  to_char(c.expiry_date, 'YYYY-MM-DD') AS expiry_date`;

function parseOrThrow<T>(
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { flatten(): unknown } } },
  raw: unknown,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
  return parsed.data;
}

/** Today's date in Lagos as YYYY-MM-DD. */
export function lagosToday(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
}

/** Deadlines fall due at 09:00 Lagos time (08:00 UTC) on the given date. */
function dueAt(isoDate: string): Date {
  return new Date(`${isoDate}T08:00:00Z`);
}

function addDays(isoDate: string, days: number): string {
  return new Date(new Date(`${isoDate}T00:00:00Z`).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

function presentContract(c: ContractRow, matterReference?: string) {
  const today = lagosToday();
  return {
    id: c.id,
    matterId: c.matter_id,
    matterReference: matterReference ?? null,
    title: c.title,
    contractType: c.contract_type,
    counterpartyName: c.counterparty_name,
    status: c.status,
    templateId: c.template_id,
    documentId: c.document_id,
    ownerUserId: c.owner_user_id,
    effectiveDate: c.effective_date,
    expiryDate: c.expiry_date,
    daysToExpiry: c.expiry_date
      ? Math.round((Date.parse(`${c.expiry_date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS)
      : null,
    autoRenews: c.auto_renews,
    renewalTermMonths: c.renewal_term_months,
    noticePeriodDays: c.notice_period_days,
    noticeDeadline:
      c.expiry_date && c.notice_period_days ? addDays(c.expiry_date, -c.notice_period_days) : null,
    renewalCount: c.renewal_count,
    contractValueMinor: c.contract_value_minor === null ? null : Number(c.contract_value_minor),
    currency: c.currency,
    governingLaw: c.governing_law,
    alertOffsetsDays: c.alert_offsets_days,
    keyTermsStatus: c.key_terms_status,
    proposedKeyTerms: c.proposed_key_terms,
    verifiedKeyTerms: c.verified_key_terms,
    expiryObligationId: c.expiry_obligation_id,
    noticeObligationId: c.notice_obligation_id,
    statusNote: c.status_note,
  };
}

// ============================================================================
// Deadline arming (shared by the API and the lifecycle worker)
// ============================================================================

async function closeObligation(
  client: PoolClient,
  obligationId: string | null,
  status: 'FULFILLED' | 'CANCELLED',
  note: string,
): Promise<void> {
  if (!obligationId) return;
  const res = await client.query(
    `UPDATE obligations SET status = $1, status_note = $2, updated_at = now(),
            fulfilled_at = CASE WHEN $1 = 'FULFILLED' THEN now() ELSE fulfilled_at END
      WHERE id = $3 AND status IN ('ACTIVE', 'OVERDUE')`,
    [status, note, obligationId],
  );
  if ((res.rowCount ?? 0) > 0) await cancelPendingReminders(client, obligationId, `CONTRACT_${status}`);
}

/**
 * Creates or moves the two deadlines an active contract carries: its expiry
 * (or auto-renewal) date, and the last day to serve notice. Both feed the
 * obligation engine, so reminders, overdue handling and the deadline register
 * work the same as for any other obligation.
 */
async function armContractObligations(
  client: PoolClient,
  contract: ContractRow,
  matterReference: string,
  actingUserId: string,
): Promise<{ expiryObligationId: string | null; noticeObligationId: string | null }> {
  const upsert = async (
    existingId: string | null,
    applicable: boolean,
    spec: { title: string; due: Date; offsets: number[] },
  ): Promise<string | null> => {
    if (!applicable) {
      await closeObligation(client, existingId, 'CANCELLED', 'No longer applies to this contract.');
      return null;
    }
    const status = spec.due.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE';
    let obligationId: string | null = null;
    if (existingId) {
      const upd = await client.query<{ id: string }>(
        `UPDATE obligations
            SET title = $1, due_date = $2::timestamptz, status = $3, reminder_offsets_days = $4,
                responsible_user_id = $5, updated_at = now()
          WHERE id = $6 AND status IN ('ACTIVE', 'OVERDUE')
          RETURNING id`,
        [spec.title, spec.due.toISOString(), status, spec.offsets, contract.owner_user_id, existingId],
      );
      obligationId = upd.rows[0]?.id ?? null;
    }
    if (!obligationId) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO obligations (
           tenant_id, matter_id, title, obligation_type, due_date, status, reminder_channels,
           reminder_offsets_days, responsible_user_id, verified_human_origin, created_by_user_id
         ) VALUES ($1,$2,$3,'RENEWAL',$4::timestamptz,$5,ARRAY['EMAIL']::text[],$6,$7,true,$8)
         RETURNING id`,
        [
          contract.tenant_id,
          contract.matter_id,
          spec.title,
          spec.due.toISOString(),
          status,
          spec.offsets,
          contract.owner_user_id,
          actingUserId,
        ],
      );
      obligationId = ins.rows[0]!.id;
    }
    await scheduleObligationReminders(client, {
      tenantId: contract.tenant_id,
      matterId: contract.matter_id,
      matterReference,
      obligationId,
      title: spec.title,
      dueDate: spec.due,
      channels: ['EMAIL'],
      offsetsDays: spec.offsets,
      recipientUserId: contract.owner_user_id,
    });
    return obligationId;
  };

  const expiry = contract.expiry_date;
  const expiryObligationId = await upsert(contract.expiry_obligation_id, Boolean(expiry), {
    title: contract.auto_renews
      ? `Auto-renews: ${contract.title} (${contract.counterparty_name})`
      : `Expires: ${contract.title} (${contract.counterparty_name})`,
    due: expiry ? dueAt(expiry) : new Date(0),
    offsets: contract.alert_offsets_days,
  });
  const noticeDate =
    expiry && contract.notice_period_days ? addDays(expiry, -contract.notice_period_days) : null;
  const noticeObligationId = await upsert(contract.notice_obligation_id, Boolean(noticeDate), {
    title: contract.auto_renews
      ? `Last day to give notice to stop auto-renewal: ${contract.title}`
      : `Last day to give notice under: ${contract.title}`,
    due: noticeDate ? dueAt(noticeDate) : new Date(0),
    offsets: NOTICE_ALERT_OFFSETS,
  });
  await client.query(
    'UPDATE contracts SET expiry_obligation_id = $1, notice_obligation_id = $2 WHERE id = $3',
    [expiryObligationId, noticeObligationId, contract.id],
  );
  return { expiryObligationId, noticeObligationId };
}

// ============================================================================
// TEMPLATES
// ============================================================================

@Injectable()
export class ContractTemplatesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private present(r: {
    id: string;
    name: string;
    contract_type: string;
    description: string | null;
    body: string;
    placeholders: string[];
    version: number;
    supersedes_template_id: string | null;
    is_active: boolean;
    created_at: Date;
  }) {
    return {
      id: r.id,
      name: r.name,
      contractType: r.contract_type,
      description: r.description,
      body: r.body,
      placeholders: r.placeholders,
      version: r.version,
      supersedesTemplateId: r.supersedes_template_id,
      isActive: r.is_active,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async create(actor: WorkspaceClaims, rawBody: unknown) {
    const input = parseOrThrow(CreateContractTemplateSchema, rawBody);
    const placeholders = extractTemplatePlaceholders(input.body);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query(
          `INSERT INTO contract_templates (tenant_id, name, contract_type, description, body, placeholders, created_by_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [actor.tenantId, input.name, input.contractType, input.description ?? null, input.body, placeholders, actor.sub],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_TEMPLATE_CREATED',
          entityType: 'contract_template',
          entityId: res.rows[0].id,
          payload: { name: input.name, contractType: input.contractType, placeholders },
        });
        return this.present(res.rows[0]);
      },
    );
  }

  async list(actor: WorkspaceClaims, includeInactive: boolean) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query(
          `SELECT * FROM contract_templates WHERE ($1 OR is_active) ORDER BY name, version DESC`,
          [includeInactive],
        );
        return { templates: res.rows.map((r) => this.present(r)) };
      },
    );
  }

  /** Templates are versioned, never edited in place: drafts keep pointing at the text they used. */
  async newVersion(actor: WorkspaceClaims, templateId: string, rawBody: unknown) {
    const input = parseOrThrow(NewContractTemplateVersionSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const cur = await client.query(
          'SELECT * FROM contract_templates WHERE id = $1 FOR UPDATE',
          [templateId],
        );
        const t = cur.rows[0];
        if (!t) throw new NotFoundException('Template not found.');
        if (!t.is_active) throw new ConflictException('TEMPLATE_SUPERSEDED: only the active version can be revised.');
        await client.query('UPDATE contract_templates SET is_active = false WHERE id = $1', [templateId]);
        const placeholders = extractTemplatePlaceholders(input.body);
        const res = await client.query(
          `INSERT INTO contract_templates (
             tenant_id, name, contract_type, description, body, placeholders, version,
             supersedes_template_id, created_by_user_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [
            actor.tenantId,
            t.name,
            t.contract_type,
            input.description ?? t.description,
            input.body,
            placeholders,
            t.version + 1,
            templateId,
            actor.sub,
          ],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_TEMPLATE_REVISED',
          entityType: 'contract_template',
          entityId: res.rows[0].id,
          payload: { supersedes: templateId, version: t.version + 1 },
        });
        return this.present(res.rows[0]);
      },
    );
  }

  async deactivate(actor: WorkspaceClaims, templateId: string) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query(
          'UPDATE contract_templates SET is_active = false WHERE id = $1 RETURNING id',
          [templateId],
        );
        if (!res.rows[0]) throw new NotFoundException('Template not found.');
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_TEMPLATE_DEACTIVATED',
          entityType: 'contract_template',
          entityId: templateId,
          payload: {},
        });
        return { templateId, isActive: false };
      },
    );
  }
}

// ============================================================================
// CONTRACTS
// ============================================================================

@Injectable()
export class ContractsService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
    private readonly infra: InfrastructureService,
    private readonly matters: MattersService,
  ) {}

  private async loadContractsMatter(client: PoolClient, matterId: string) {
    const res = await client.query<{
      id: string;
      reference_code: string;
      module: string;
      currency: string;
      is_restricted: boolean;
      created_by_user_id: string;
    }>(
      'SELECT id, reference_code, module, currency, is_restricted, created_by_user_id FROM matters WHERE id = $1',
      [matterId],
    );
    const matter = res.rows[0];
    if (!matter) throw new NotFoundException('Matter not found or access denied.');
    if (matter.module !== 'CONTRACTS') {
      throw new BadRequestException('MATTER_NOT_CONTRACTS_MODULE: contracts live on Contracts matters (use a Property -> Contracts handoff).');
    }
    return matter;
  }

  private async lockContract(client: PoolClient, matterId: string, contractId: string): Promise<ContractRow> {
    const res = await client.query<ContractRow>(
      `SELECT ${CONTRACT_COLUMNS} FROM contracts c WHERE c.id = $1 AND c.matter_id = $2 FOR UPDATE`,
      [contractId, matterId],
    );
    if (!res.rows[0]) throw new NotFoundException('Contract not found.');
    return res.rows[0];
  }

  private async reload(client: PoolClient, contractId: string): Promise<ContractRow> {
    const res = await client.query<ContractRow>(
      `SELECT ${CONTRACT_COLUMNS} FROM contracts c WHERE c.id = $1`,
      [contractId],
    );
    return res.rows[0]!;
  }

  private async assertDocumentInMatter(client: PoolClient, matterId: string, documentId: string | undefined) {
    if (!documentId) return;
    const res = await client.query('SELECT 1 FROM documents WHERE id = $1 AND matter_id = $2', [documentId, matterId]);
    if (res.rows.length === 0) throw new BadRequestException('Document must be in this Matter Vault.');
  }

  async createContract(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
    internal: { templateId?: string } = {},
  ) {
    const input: CreateContractInput = parseOrThrow(CreateContractSchema, rawBody);
    if (input.effectiveDate && input.expiryDate && input.expiryDate < input.effectiveDate) {
      throw new BadRequestException('expiryDate cannot be before effectiveDate.');
    }
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        await this.assertDocumentInMatter(client, matterId, input.documentId);
        const owner = input.ownerUserId ?? actor.sub;
        await assertEligibleResponsible(client, actor.tenantId, matter, owner);
        const res = await client.query<{ id: string }>(
          `INSERT INTO contracts (
             tenant_id, matter_id, title, contract_type, counterparty_name, template_id, document_id,
             owner_user_id, effective_date, expiry_date, auto_renews, renewal_term_months,
             notice_period_days, contract_value_minor, currency, governing_law, alert_offsets_days,
             created_by_user_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::date,$10::date,$11,$12,$13,$14,$15,$16,$17,$18)
           RETURNING id`,
          [
            actor.tenantId,
            matterId,
            input.title,
            input.contractType,
            input.counterpartyName,
            internal.templateId ?? null,
            input.documentId ?? null,
            owner,
            input.effectiveDate ?? null,
            input.expiryDate ?? null,
            input.autoRenews ?? false,
            input.renewalTermMonths ?? null,
            input.noticePeriodDays ?? null,
            input.contractValueMinor ?? null,
            matter.currency,
            input.governingLaw ?? null,
            input.alertOffsetsDays ?? [90, 30, 7],
            actor.sub,
          ],
        );
        const contractId = res.rows[0]!.id;
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_CREATED',
          entityType: 'contract',
          entityId: contractId,
          payload: {
            title: input.title,
            contractType: input.contractType,
            counterpartyName: input.counterpartyName,
            templateId: internal.templateId ?? null,
          },
        });
        return presentContract(await this.reload(client, contractId), matter.reference_code);
      },
    );
  }

  async createFromTemplate(actor: WorkspaceClaims, matterId: string, rawBody: unknown) {
    const input = parseOrThrow(CreateContractFromTemplateSchema, rawBody);
    const template = await withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await this.loadContractsMatter(client, matterId);
        const res = await client.query<{ id: string; body: string; contract_type: string; is_active: boolean; name: string; version: number }>(
          'SELECT id, body, contract_type, is_active, name, version FROM contract_templates WHERE id = $1',
          [input.templateId],
        );
        return res.rows[0];
      },
    );
    if (!template) throw new NotFoundException('Template not found.');
    if (!template.is_active) {
      throw new ConflictException('TEMPLATE_SUPERSEDED: use the current version of this template.');
    }
    let text: string;
    try {
      text = renderContractTemplate(template.body, {
        counterparty_name: input.counterpartyName,
        ...input.values,
      });
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Template could not be filled.');
    }

    // The filled draft goes into the vault as the contract's original.
    const fileBase = input.title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'contract';
    const uploaded = (await this.matters.uploadVaultDocument(actor, matterId, {
      title: `${input.title} (draft from ${template.name} v${template.version})`,
      fileName: `${fileBase}.txt`,
      mimeType: 'text/plain',
      category: 'COMMERCIAL_CONTRACT',
      contentBase64: Buffer.from(text, 'utf8').toString('base64'),
    })) as { documentId: string };

    const { templateId: _t, values: _v, ...rest } = input;
    return this.createContract(
      actor,
      matterId,
      { ...rest, contractType: template.contract_type, documentId: uploaded.documentId },
      { templateId: template.id },
    );
  }

  async updateContract(actor: WorkspaceClaims, matterId: string, contractId: string, rawBody: unknown) {
    const input = parseOrThrow(UpdateContractSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        const c = await this.lockContract(client, matterId, contractId);
        if (c.status === 'EXPIRED' || c.status === 'TERMINATED') {
          throw new ConflictException(`CONTRACT_CLOSED: ${c.status} contracts cannot be edited.`);
        }
        await this.assertDocumentInMatter(client, matterId, input.documentId);
        if (input.ownerUserId) await assertEligibleResponsible(client, actor.tenantId, matter, input.ownerUserId);
        const effective = input.effectiveDate ?? c.effective_date;
        const expiry = input.expiryDate ?? c.expiry_date;
        if (effective && expiry && expiry < effective) {
          throw new BadRequestException('expiryDate cannot be before effectiveDate.');
        }
        if (c.status === 'ACTIVE' && expiry && expiry < lagosToday()) {
          throw new BadRequestException('An active contract cannot be given an expiry date in the past.');
        }
        await client.query(
          `UPDATE contracts SET
             title = COALESCE($1, title),
             counterparty_name = COALESCE($2, counterparty_name),
             document_id = COALESCE($3, document_id),
             owner_user_id = COALESCE($4, owner_user_id),
             effective_date = COALESCE($5::date, effective_date),
             expiry_date = COALESCE($6::date, expiry_date),
             auto_renews = COALESCE($7, auto_renews),
             renewal_term_months = COALESCE($8, renewal_term_months),
             notice_period_days = COALESCE($9, notice_period_days),
             contract_value_minor = COALESCE($10, contract_value_minor),
             governing_law = COALESCE($11, governing_law),
             alert_offsets_days = COALESCE($12, alert_offsets_days),
             updated_at = now()
           WHERE id = $13`,
          [
            input.title ?? null,
            input.counterpartyName ?? null,
            input.documentId ?? null,
            input.ownerUserId ?? null,
            input.effectiveDate ?? null,
            input.expiryDate ?? null,
            input.autoRenews ?? null,
            input.renewalTermMonths ?? null,
            input.noticePeriodDays ?? null,
            input.contractValueMinor ?? null,
            input.governingLaw ?? null,
            input.alertOffsetsDays ?? null,
            contractId,
          ],
        );
        let updated = await this.reload(client, contractId);
        if (updated.status === 'ACTIVE') {
          await armContractObligations(client, updated, matter.reference_code, actor.sub);
          updated = await this.reload(client, contractId);
        }
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_UPDATED',
          entityType: 'contract',
          entityId: contractId,
          payload: {
            changed: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
          },
        });
        return presentContract(updated, matter.reference_code);
      },
    );
  }

  async activateContract(actor: WorkspaceClaims, matterId: string, contractId: string) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        const c = await this.lockContract(client, matterId, contractId);
        if (c.status !== 'DRAFT') {
          throw new ConflictException(`CONTRACT_NOT_DRAFT: contract is ${c.status}.`);
        }
        if (c.key_terms_status === 'PENDING_REVIEW') {
          throw new ConflictException(
            'KEY_TERMS_REVIEW_PENDING: a lawyer must verify or reject the AI-proposed key terms first.',
          );
        }
        if (!c.effective_date) {
          throw new BadRequestException('Set the effective date before activating the contract.');
        }
        if (c.expiry_date && c.expiry_date < lagosToday()) {
          throw new BadRequestException('This contract has already expired; update its dates first.');
        }
        await client.query(
          `UPDATE contracts SET status = 'ACTIVE', updated_at = now() WHERE id = $1`,
          [contractId],
        );
        const active = await this.reload(client, contractId);
        const armed = await armContractObligations(client, active, matter.reference_code, actor.sub);
        await client.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label)
           VALUES ($1,$2,'CONTRACT_ACTIVATED',$3,$4)`,
          [actor.tenantId, matterId, `Contract "${c.title}" with ${c.counterparty_name} is now active.`, actor.email],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_ACTIVATED',
          entityType: 'contract',
          entityId: contractId,
          payload: { effectiveDate: c.effective_date, expiryDate: c.expiry_date, ...armed },
        });
        return presentContract(await this.reload(client, contractId), matter.reference_code);
      },
    );
  }

  async terminateContract(actor: WorkspaceClaims, matterId: string, contractId: string, rawBody: unknown) {
    const input = parseOrThrow(TerminateContractSchema, rawBody);
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        const c = await this.lockContract(client, matterId, contractId);
        if (c.status === 'EXPIRED' || c.status === 'TERMINATED') {
          throw new ConflictException(`CONTRACT_CLOSED: contract is already ${c.status}.`);
        }
        await client.query(
          `UPDATE contracts SET status = 'TERMINATED', status_note = $1, updated_at = now() WHERE id = $2`,
          [input.reason, contractId],
        );
        await closeObligation(client, c.expiry_obligation_id, 'CANCELLED', `Contract terminated: ${input.reason}`);
        await closeObligation(client, c.notice_obligation_id, 'CANCELLED', `Contract terminated: ${input.reason}`);
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_TERMINATED',
          entityType: 'contract',
          entityId: contractId,
          payload: { previousStatus: c.status, reason: input.reason },
        });
        return presentContract(await this.reload(client, contractId), matter.reference_code);
      },
    );
  }

  async extractKeyTerms(actor: WorkspaceClaims, matterId: string, contractId: string, rawBody: unknown) {
    const input = parseOrThrow(ExtractContractKeyTermsSchema, rawBody ?? {});
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        const c = await this.lockContract(client, matterId, contractId);
        if (c.status === 'EXPIRED' || c.status === 'TERMINATED') {
          throw new ConflictException(`CONTRACT_CLOSED: contract is ${c.status}.`);
        }
        let text = input.extractedText ?? null;
        let evidenceSha: string | null = null;
        if (c.document_id) {
          const ver = await client.query<{ mime_type: string; sha256_hex: string; worm_storage_key: string }>(
            `SELECT mime_type, sha256_hex, worm_storage_key FROM document_versions
              WHERE document_id = $1 ORDER BY version_no DESC LIMIT 1`,
            [c.document_id],
          );
          const v = ver.rows[0];
          if (v) {
            evidenceSha = v.sha256_hex;
            if (!text && v.mime_type === 'text/plain') {
              const bytes = await this.infra.vault.readVerifiedOriginal({
                wormStorageKey: v.worm_storage_key,
                expectedSha256: v.sha256_hex,
              });
              text = bytes.toString('utf8');
            }
          }
        }
        if (!text) {
          throw new BadRequestException(
            'No readable contract text: attach a text version or send extractedText (e.g. OCR output).',
          );
        }
        const proposal = this.infra.aiAnalyzer.extractContractKeyTerms(text);
        await client.query(
          `UPDATE contracts SET proposed_key_terms = $1, key_terms_status = 'PENDING_REVIEW', updated_at = now()
            WHERE id = $2`,
          [JSON.stringify(proposal), contractId],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CONTRACT_KEY_TERMS_PROPOSED',
          entityType: 'contract',
          entityId: contractId,
          evidenceSha256: evidenceSha,
          payload: { provider: this.infra.aiAnalyzer.providerName, fieldsFound: proposal.citations.map((x) => x.field) },
        });
        return {
          contractId,
          keyTermsStatus: 'PENDING_REVIEW',
          proposedKeyTerms: proposal,
          matterReference: matter.reference_code,
          notice: 'AI proposal only. Nothing is applied until a lawyer verifies it.',
        };
      },
    );
  }

  async reviewKeyTerms(actor: WorkspaceClaims, matterId: string, contractId: string, rawBody: unknown) {
    const input = parseOrThrow(ReviewContractKeyTermsSchema, rawBody);
    if (input.decision === 'EDITED_AND_VERIFIED' && !input.approved) {
      throw new BadRequestException('EDITED_AND_VERIFIED needs the approved values.');
    }
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matter = await this.loadContractsMatter(client, matterId);
        const c = await this.lockContract(client, matterId, contractId);
        if (c.key_terms_status !== 'PENDING_REVIEW' || !c.proposed_key_terms) {
          throw new ConflictException('NO_KEY_TERMS_PENDING: there is no proposal awaiting review.');
        }
        if (c.status === 'EXPIRED' || c.status === 'TERMINATED') {
          throw new ConflictException(`CONTRACT_CLOSED: contract is ${c.status}.`);
        }
        const p = c.proposed_key_terms;
        let applied: Record<string, unknown> = {};
        if (input.decision !== 'REJECTED') {
          const fromProposal: Record<string, unknown> = {
            effectiveDate: p.effectiveDate ?? undefined,
            expiryDate: p.expiryDate ?? undefined,
            autoRenews: p.autoRenews ?? undefined,
            renewalTermMonths: p.renewalTermMonths ?? undefined,
            noticePeriodDays: p.noticePeriodDays ?? undefined,
            governingLaw: p.governingLaw ?? undefined,
            // A value in another currency is never applied silently.
            contractValueMinor: p.currency === c.currency ? (p.contractValueMinor ?? undefined) : undefined,
          };
          applied = Object.fromEntries(
            Object.entries({ ...fromProposal, ...(input.approved ?? {}) }).filter(([, v]) => v !== undefined),
          );
          const eff = (applied.effectiveDate as string | undefined) ?? c.effective_date;
          const exp = (applied.expiryDate as string | undefined) ?? c.expiry_date;
          if (eff && exp && exp < eff) throw new BadRequestException('Approved expiry date is before the effective date.');
          await client.query(
            `UPDATE contracts SET
               effective_date = COALESCE($1::date, effective_date),
               expiry_date = COALESCE($2::date, expiry_date),
               auto_renews = COALESCE($3, auto_renews),
               renewal_term_months = COALESCE($4, renewal_term_months),
               notice_period_days = COALESCE($5, notice_period_days),
               governing_law = COALESCE($6, governing_law),
               contract_value_minor = COALESCE($7, contract_value_minor)
             WHERE id = $8`,
            [
              applied.effectiveDate ?? null,
              applied.expiryDate ?? null,
              applied.autoRenews ?? null,
              applied.renewalTermMonths ?? null,
              applied.noticePeriodDays ?? null,
              applied.governingLaw ?? null,
              applied.contractValueMinor ?? null,
              contractId,
            ],
          );
        }
        await client.query(
          `UPDATE contracts SET key_terms_status = $1, verified_key_terms = $2,
                  key_terms_reviewed_by_user_id = $3, key_terms_reviewed_at = now(), updated_at = now()
            WHERE id = $4`,
          [input.decision, input.decision === 'REJECTED' ? null : JSON.stringify(applied), actor.sub, contractId],
        );
        let updated = await this.reload(client, contractId);
        if (updated.status === 'ACTIVE' && input.decision !== 'REJECTED') {
          await armContractObligations(client, updated, matter.reference_code, actor.sub);
          updated = await this.reload(client, contractId);
        }
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: `CONTRACT_KEY_TERMS_${input.decision}`,
          entityType: 'contract',
          entityId: contractId,
          payload: { applied, reviewerNotes: input.reviewerNotes ?? null },
        });
        return presentContract(updated, matter.reference_code);
      },
    );
  }

  async getContract(actor: WorkspaceClaims, matterId: string, contractId: string) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query<ContractRow & { reference_code: string }>(
          `SELECT ${CONTRACT_COLUMNS}, m.reference_code FROM contracts c JOIN matters m ON m.id = c.matter_id
            WHERE c.id = $1 AND c.matter_id = $2`,
          [contractId, matterId],
        );
        const c = res.rows[0];
        if (!c) throw new NotFoundException('Contract not found.');
        const obs = await client.query(
          `SELECT id, title, due_date, status FROM obligations WHERE id = ANY($1::uuid[]) ORDER BY due_date`,
          [[c.expiry_obligation_id, c.notice_obligation_id].filter(Boolean)],
        );
        return { ...presentContract(c, c.reference_code), deadlines: obs.rows };
      },
    );
  }

  /** Active contracts register across every matter the caller can see. */
  async listContracts(actor: WorkspaceClaims, rawQuery: unknown) {
    const q = parseOrThrow(ListContractsQuerySchema, rawQuery ?? {});
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query<ContractRow & { reference_code: string; next_deadline: Date | null }>(
          `SELECT ${CONTRACT_COLUMNS}, m.reference_code,
                  (SELECT min(o.due_date) FROM obligations o
                    WHERE o.id IN (c.expiry_obligation_id, c.notice_obligation_id)
                      AND o.status IN ('ACTIVE', 'OVERDUE')) AS next_deadline
             FROM contracts c JOIN matters m ON m.id = c.matter_id
            WHERE ($1::text IS NULL OR c.status = $1)
              AND ($2::text IS NULL OR c.contract_type = $2)
              AND ($3::uuid IS NULL OR c.matter_id = $3)
              AND ($4::int IS NULL OR (c.expiry_date IS NOT NULL AND c.expiry_date <= $5::date + $4))
            ORDER BY c.expiry_date ASC NULLS LAST, c.title
            LIMIT 500`,
          [q.status ?? null, q.contractType ?? null, q.matterId ?? null, q.expiringWithinDays ?? null, lagosToday()],
        );
        const contracts = res.rows.map((r) => ({
          ...presentContract(r, r.reference_code),
          nextDeadline: r.next_deadline ? new Date(r.next_deadline).toISOString() : null,
        }));
        const active = contracts.filter((c) => c.status === 'ACTIVE');
        return {
          summary: {
            total: contracts.length,
            active: active.length,
            expiringIn90Days: active.filter((c) => c.daysToExpiry !== null && c.daysToExpiry <= 90).length,
            autoRenewing: active.filter((c) => c.autoRenews).length,
            awaitingKeyTermReview: contracts.filter((c) => c.keyTermsStatus === 'PENDING_REVIEW').length,
          },
          contracts,
        };
      },
    );
  }
}

// ============================================================================
// LIFECYCLE WORKER: expiry and auto-renewal
// ============================================================================

/**
 * Once a contract's expiry date has passed (Lagos time) it either expires or,
 * if it auto-renews, rolls forward by its renewal term and gets fresh
 * deadlines. Runs per tenant in SYSTEM mode. Interval:
 * CONTRACT_SWEEP_INTERVAL_MS (default 1h; 0 disables the timer).
 */
@Injectable()
export class ContractLifecycleService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ContractLifecycle');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(process.env.CONTRACT_SWEEP_INTERVAL_MS ?? 3_600_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err: unknown) =>
        this.logger.error(`Contract sweep failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(now: Date = new Date()): Promise<{ expired: number; renewed: number }> {
    const totals = { expired: 0, renewed: 0 };
    if (this.running) return totals;
    this.running = true;
    try {
      const today = lagosToday(now);
      const tenants = await this.db.pool.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM tenant_modules WHERE module = 'CONTRACTS'`,
      );
      for (const { tenant_id: tenantId } of tenants.rows) {
        await withSystemContext(this.db.pool, tenantId, async (client) => {
          const due = await client.query<ContractRow & { reference_code: string }>(
            `SELECT ${CONTRACT_COLUMNS}, m.reference_code
               FROM contracts c JOIN matters m ON m.id = c.matter_id
              WHERE c.status = 'ACTIVE' AND c.expiry_date < $1::date
              ORDER BY c.expiry_date
              LIMIT 200
              FOR UPDATE OF c SKIP LOCKED`,
            [today],
          );
          for (const c of due.rows) {
            if (c.auto_renews) {
              const months = c.renewal_term_months ?? 12;
              let expiry = c.expiry_date!;
              let rounds = 0;
              while (expiry < today && rounds < 50) {
                expiry = addTermToDate(addDays(expiry, 1), months);
                rounds += 1;
              }
              await closeObligation(client, c.expiry_obligation_id, 'FULFILLED', 'Contract auto-renewed.');
              await closeObligation(client, c.notice_obligation_id, 'FULFILLED', 'Contract auto-renewed.');
              await client.query(
                `UPDATE contracts SET expiry_date = $1::date, renewal_count = renewal_count + $2,
                        expiry_obligation_id = NULL, notice_obligation_id = NULL, updated_at = now()
                  WHERE id = $3`,
                [expiry, rounds, c.id],
              );
              const renewed = await client.query<ContractRow>(
                `SELECT ${CONTRACT_COLUMNS} FROM contracts c WHERE c.id = $1`,
                [c.id],
              );
              await armContractObligations(client, renewed.rows[0]!, c.reference_code, c.owner_user_id);
              await this.audit.appendEvent(client, {
                tenantId,
                matterId: c.matter_id,
                actorMode: 'SYSTEM',
                action: 'CONTRACT_AUTO_RENEWED',
                entityType: 'contract',
                entityId: c.id,
                payload: { previousExpiry: c.expiry_date, newExpiry: expiry, renewalTermMonths: months, rounds },
              });
              totals.renewed += 1;
            } else {
              await client.query(
                `UPDATE contracts SET status = 'EXPIRED', updated_at = now() WHERE id = $1`,
                [c.id],
              );
              await closeObligation(client, c.expiry_obligation_id, 'FULFILLED', 'Contract reached its expiry date.');
              await closeObligation(client, c.notice_obligation_id, 'CANCELLED', 'Contract expired.');
              await this.audit.appendEvent(client, {
                tenantId,
                matterId: c.matter_id,
                actorMode: 'SYSTEM',
                action: 'CONTRACT_EXPIRED',
                entityType: 'contract',
                entityId: c.id,
                payload: { expiryDate: c.expiry_date },
              });
              totals.expired += 1;
            }
          }
        });
      }
      return totals;
    } finally {
      this.running = false;
    }
  }
}

// ============================================================================
// HTTP
// ============================================================================

@Controller('api/v1')
export class ContractsController {
  constructor(
    private readonly contracts: ContractsService,
    private readonly templates: ContractTemplatesService,
  ) {}

  @RequirePermissions('matter:read')
  @Get('contract-templates')
  listTemplates(@CurrentWorkspaceUser() user: WorkspaceClaims, @Query('includeInactive') includeInactive?: string) {
    return this.templates.list(user, includeInactive === 'true');
  }

  @RequirePermissions('contract_template:manage')
  @Post('contract-templates')
  createTemplate(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.templates.create(user, body);
  }

  @RequirePermissions('contract_template:manage')
  @Post('contract-templates/:templateId/versions')
  newTemplateVersion(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @Body() body: unknown,
  ) {
    return this.templates.newVersion(user, templateId, body);
  }

  @RequirePermissions('contract_template:manage')
  @Post('contract-templates/:templateId/deactivate')
  deactivateTemplate(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('templateId', ParseUUIDPipe) templateId: string,
  ) {
    return this.templates.deactivate(user, templateId);
  }

  @RequirePermissions('matter:read')
  @Get('contracts')
  register(@CurrentWorkspaceUser() user: WorkspaceClaims, @Query() query: unknown) {
    return this.contracts.listContracts(user, query);
  }

  @RequirePermissions('matter:update')
  @Post('matters/:matterId/contracts')
  create(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.createContract(user, matterId, body);
  }

  @RequirePermissions('matter:update', 'vault:upload')
  @Post('matters/:matterId/contracts/from-template')
  createFromTemplate(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.createFromTemplate(user, matterId, body);
  }

  @RequirePermissions('matter:read')
  @Get('matters/:matterId/contracts/:contractId')
  getOne(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
  ) {
    return this.contracts.getContract(user, matterId, contractId);
  }

  @RequirePermissions('matter:update')
  @Patch('matters/:matterId/contracts/:contractId')
  update(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.updateContract(user, matterId, contractId, body);
  }

  @RequirePermissions('contract:approve')
  @Post('matters/:matterId/contracts/:contractId/activate')
  activate(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
  ) {
    return this.contracts.activateContract(user, matterId, contractId);
  }

  @RequirePermissions('contract:approve')
  @Post('matters/:matterId/contracts/:contractId/terminate')
  terminate(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.terminateContract(user, matterId, contractId, body);
  }

  @RequirePermissions('matter:update')
  @Post('matters/:matterId/contracts/:contractId/key-terms/extract')
  extract(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.extractKeyTerms(user, matterId, contractId, body);
  }

  @RequirePermissions('ai:review_verify')
  @Post('matters/:matterId/contracts/:contractId/key-terms/review')
  review(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('contractId', ParseUUIDPipe) contractId: string,
    @Body() body: unknown,
  ) {
    return this.contracts.reviewKeyTerms(user, matterId, contractId, body);
  }
}

@Module({
  imports: [MattersModule],
  controllers: [ContractsController],
  providers: [ContractsService, ContractTemplatesService, ContractLifecycleService],
  exports: [ContractLifecycleService],
})
export class ContractsModule {}
