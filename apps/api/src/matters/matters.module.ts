import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { validateSafeDocumentPayload } from '@legalos/adapters';
import {
  AddMatterPartySchema,
  CreateCrossModuleLinkSchema,
  CreateMatterSchema,
  CreateMilestoneSchema,
  CreatePaymentStageSchema,
  DEFAULT_REMINDER_OFFSETS_DAYS,
  DocumentCategorySchema,
  EthicalWallRuleSchema,
  LEGALOS_NON_RELIANCE_DISCLAIMER,
  NIGERIA_CONVEYANCING_PACK,
  PartyRoleSchema,
  ReviewAiExtractionSchema,
  UpdateDueDiligenceItemSchema,
  UploadDocumentSchema,
  VerifyMilestoneSchema,
  VisibilityScopeSchema,
  computePaymentStageGate,
  hasStaffPermission,
  isAiExtractionHumanVerified,
  type MilestoneStatus,
  type PaymentStageStatus,
} from '@legalos/contracts';
import {
  generateOpaqueToken,
  generateTotpSecret,
  hashPassword,
} from '@legalos/crypto';
import { withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  CurrentWorkspaceUser,
  DbService,
  InfrastructureService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { scheduleObligationReminders } from '../obligations/reminder-schedule.js';
import { claimConflictCheckForMatter } from '../compliance/compliance.module.js';

const AddTeamMemberSchema = z.object({
  userId: z.string().uuid(),
});

const UpdateDocVisibilitySchema = z.object({
  visibilityScope: VisibilityScopeSchema,
  visibleToPartyRoles: z.array(PartyRoleSchema).default([]),
});

const VerifyPaymentStageSchema = z.object({
  receiptDocumentVersionId: z.string().uuid(),
});

const CreateTaskSchema = z.object({
  title: z.string().min(2).max(200),
  assigneeUserId: z.string().uuid().optional(),
  dueDateIso: z
    .string()
    .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid ISO timestamp')
    .optional(),
  requiresPartnerApproval: z.boolean().default(false),
});

const ReviewPortalIntakeSchema = z.object({
  decision: z.enum(['PROMOTED_TO_VAULT', 'REJECTED']),
  category: DocumentCategorySchema.default('PAYMENT_RECEIPT'),
  visibilityScope: VisibilityScopeSchema.default('INTERNAL_ONLY'),
  visibleToPartyRoles: z
    .array(PartyRoleSchema)
    .default(['CLIENT', 'BUYER', 'SELLER']),
});

/** Allowed cross-module handoffs (LegalOS spec: cross-module flows). */
const CROSS_MODULE_FLOWS: Record<
  'PROPERTY_TO_CONTRACTS' | 'CONTRACTS_TO_LITIGATION' | 'CONTRACTS_COMPLIANCE_SYNC' | 'COMPLIANCE_TO_PROPERTY',
  { from: string; to: string }
> = {
  PROPERTY_TO_CONTRACTS: { from: 'PROPERTY', to: 'CONTRACTS' },
  CONTRACTS_TO_LITIGATION: { from: 'CONTRACTS', to: 'LITIGATION' },
  CONTRACTS_COMPLIANCE_SYNC: { from: 'CONTRACTS', to: 'COMPLIANCE' },
  COMPLIANCE_TO_PROPERTY: { from: 'COMPLIANCE', to: 'PROPERTY' },
};

@Injectable()
export class MattersService {
  constructor(
    private readonly db: DbService,
    private readonly crypto: CryptoService,
    private readonly infra: InfrastructureService,
    private readonly audit: AuditLedgerService,
  ) {}

  private async getTenantWrappedDek(tenantId: string): Promise<string> {
    const res = await this.db.pool.query<{ wrapped_dek: string }>(
      'SELECT wrapped_dek FROM tenants WHERE id = $1',
      [tenantId],
    );
    if (!res.rows[0]) throw new NotFoundException('Tenant not found.');
    return res.rows[0].wrapped_dek;
  }

  private async assertModuleEntitled(
    tenantId: string,
    mod: string,
  ): Promise<void> {
    const res = await this.db.pool.query(
      'SELECT 1 FROM tenant_modules WHERE tenant_id = $1 AND module = $2',
      [tenantId, mod],
    );
    if (res.rows.length === 0) {
      throw new ForbiddenException(
        `MODULE_NOT_ENABLED: Workspace has not enabled the ${mod} module yet.`,
      );
    }
  }

  private async assertActiveTenantMember(
    client: PoolClient,
    tenantId: string,
    targetUserId: string,
  ): Promise<void> {
    const res = await client.query(
      'SELECT 1 FROM tenant_members WHERE tenant_id = $1 AND user_id = $2 AND is_active = true',
      [tenantId, targetUserId],
    );
    if (res.rows.length === 0) {
      throw new BadRequestException(
        'TARGET_NOT_TENANT_MEMBER: Specified user is not an active staff member of this workspace.',
      );
    }
  }

  async createMatter(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = CreateMatterSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    await this.assertModuleEntitled(actor.tenantId, input.module);

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const dupRef = await client.query(
          'SELECT 1 FROM matters WHERE tenant_id = $1 AND reference_code = $2',
          [actor.tenantId, input.referenceCode],
        );
        if (dupRef.rows.length > 0) {
          throw new ConflictException(
            `DUPLICATE_MATTER_REFERENCE: Reference code "${input.referenceCode}" already exists in this workspace.`,
          );
        }

        const matterRes = await client.query<{ id: string }>(
          `INSERT INTO matters (
            tenant_id, reference_code, title, module, jurisdiction, currency,
            description, is_restricted, lead_lawyer_user_id, created_by_user_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
          RETURNING id`,
          [
            actor.tenantId,
            input.referenceCode,
            input.title,
            input.module,
            input.jurisdiction,
            input.currency,
            input.description ?? null,
            input.isRestricted,
            actor.sub,
          ],
        );
        const matterId = matterRes.rows[0]!.id;
        await claimConflictCheckForMatter(client, actor.tenantId, matterId, input.conflictCheckId);

        // Creator is always added to matter_team_members (critical when isRestricted = true)
        await client.query(
          `INSERT INTO matter_team_members (matter_id, tenant_id, user_id, added_by_user_id)
           VALUES ($1,$2,$3,$3)
           ON CONFLICT DO NOTHING`,
          [matterId, actor.tenantId, actor.sub],
        );

        await client.query(
          `INSERT INTO timeline_events (
            tenant_id, matter_id, event_type, summary, actor_label, visibility_scope, visible_to_party_roles
          ) VALUES ($1,$2,'MATTER_OPENED',$3,$4,'ALL_PORTAL_PARTIES',ARRAY['CLIENT','BUYER','SELLER']::text[])`,
          [
            actor.tenantId,
            matterId,
            `Matter "${input.title}" (${input.referenceCode}) opened under ${input.module}.`,
            actor.email,
          ],
        );

        let seededMilestones: Array<{ id: string; title: string }> = [];

        if (input.module === 'PROPERTY' && input.propertyDetails) {
          const prop = input.propertyDetails;
          await client.query(
            `INSERT INTO property_transactions (
              matter_id, tenant_id, property_address, title_type,
              title_reference_number, survey_plan_number, local_government_area,
              state_or_region, agreed_purchase_price_minor, currency
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              matterId,
              actor.tenantId,
              prop.propertyAddress,
              prop.titleType,
              prop.titleReferenceNumber ?? null,
              prop.surveyPlanNumber ?? null,
              prop.localGovernmentArea ?? null,
              prop.stateOrRegion,
              prop.agreedPurchasePriceMinor,
              input.currency,
            ],
          );

          if (prop.seedDefaultConveyancingPack) {
            for (const tpl of NIGERIA_CONVEYANCING_PACK) {
              await client.query(
                `INSERT INTO due_diligence_items (
                  tenant_id, matter_id, code, title, category,
                  authority_or_registry, requires_evidence_document,
                  visibility_scope, visible_to_party_roles
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,'SELECTED_PARTY_ROLES',$8)`,
                [
                  actor.tenantId,
                  matterId,
                  tpl.code,
                  tpl.title,
                  tpl.category,
                  tpl.authorityOrRegistry,
                  tpl.requiresEvidenceDocument,
                  tpl.defaultVisibleToPartyRoles,
                ],
              );
            }

            const defaultMilestones = [
              {
                seq: 1,
                title: 'Root of Title & Land Registry Search Verified',
                roles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
              },
              {
                seq: 2,
                title: 'Survey Plan Charting & Physical Beacon Clearance Verified',
                roles: ['CLIENT', 'BUYER', 'SURVEYOR', 'AGENT'],
              },
              {
                seq: 3,
                title: 'Contract of Sale & Deed of Assignment Executed',
                roles: ['CLIENT', 'BUYER', 'SELLER', 'AGENT'],
              },
              {
                seq: 4,
                title: "Governor's Consent & Perfection Completed",
                roles: ['CLIENT', 'BUYER', 'SELLER'],
              },
            ];

            for (const ms of defaultMilestones) {
              const mRes = await client.query<{ id: string }>(
                `INSERT INTO milestones (
                  tenant_id, matter_id, title, sequence_order,
                  visibility_scope, visible_to_party_roles
                ) VALUES ($1,$2,$3,$4,'SELECTED_PARTY_ROLES',$5)
                RETURNING id`,
                [actor.tenantId, matterId, ms.title, ms.seq, ms.roles],
              );
              seededMilestones.push({ id: mRes.rows[0]!.id, title: ms.title });
            }
          }
        }

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'MATTER_CREATED',
          entityType: 'matter',
          entityId: matterId,
          payload: {
            referenceCode: input.referenceCode,
            module: input.module,
            isRestricted: input.isRestricted,
          },
        });

        return {
          matterId,
          referenceCode: input.referenceCode,
          title: input.title,
          module: input.module,
          seededMilestones,
        };
      },
    );
  }

  async listMatters(actor: WorkspaceClaims) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query(
          `SELECT
            m.*,
            pt.property_address,
            pt.title_type,
            pt.agreed_purchase_price_minor,
            (SELECT count(*)::int FROM documents d WHERE d.matter_id = m.id) AS document_count,
            (SELECT count(*)::int FROM ai_extractions ai WHERE ai.matter_id = m.id AND ai.review_status = 'PENDING_REVIEW') AS pending_ai_reviews,
            (SELECT count(*)::int FROM milestones ms WHERE ms.matter_id = m.id AND ms.status = 'VERIFIED') AS verified_milestones,
            (SELECT count(*)::int FROM milestones ms WHERE ms.matter_id = m.id) AS total_milestones
           FROM matters m
           LEFT JOIN property_transactions pt ON pt.matter_id = m.id
           ORDER BY m.created_at DESC`,
        );
        return {
          disclaimer: LEGALOS_NON_RELIANCE_DISCLAIMER,
          matters: res.rows,
        };
      },
    );
  }

  async getMatterDossier(actor: WorkspaceClaims, matterId: string) {
    const wrappedDek = await this.getTenantWrappedDek(actor.tenantId);

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matterRes = await client.query(
          'SELECT * FROM matters WHERE id = $1',
          [matterId],
        );
        const matter = matterRes.rows[0];
        if (!matter) {
          throw new NotFoundException(
            'Matter not found or access blocked by ethical wall / restriction policy.',
          );
        }

        const propRes = await client.query(
          'SELECT * FROM property_transactions WHERE matter_id = $1',
          [matterId],
        );
        const partiesRes = await client.query(
          `SELECT mp.*, u.email, u.full_name
           FROM matter_parties mp
           JOIN users u ON u.id = mp.user_id
           WHERE mp.matter_id = $1
           ORDER BY mp.created_at ASC`,
          [matterId],
        );
        const wallsRes = await client.query(
          `SELECT ew.*, u.email AS excluded_email, u.full_name AS excluded_name
           FROM matter_ethical_walls ew
           JOIN users u ON u.id = ew.excluded_user_id
           WHERE ew.matter_id = $1`,
          [matterId],
        );
        const docsRes = await client.query(
          'SELECT * FROM documents WHERE matter_id = $1 ORDER BY created_at DESC',
          [matterId],
        );
        const versionsRes = await client.query(
          'SELECT * FROM document_versions WHERE matter_id = $1 ORDER BY created_at DESC',
          [matterId],
        );
        const aiRes = await client.query(
          'SELECT * FROM ai_extractions WHERE matter_id = $1 ORDER BY created_at DESC',
          [matterId],
        );
        const ddRes = await client.query(
          'SELECT * FROM due_diligence_items WHERE matter_id = $1 ORDER BY code ASC',
          [matterId],
        );
        const milestonesRes = await client.query(
          'SELECT * FROM milestones WHERE matter_id = $1 ORDER BY sequence_order ASC',
          [matterId],
        );
        const stagesRes = await client.query(
          'SELECT * FROM payment_stages WHERE matter_id = $1 ORDER BY sequence_order ASC',
          [matterId],
        );
        const tasksRes = await client.query(
          'SELECT * FROM tasks WHERE matter_id = $1 ORDER BY created_at DESC',
          [matterId],
        );
        const obligationsRes = await client.query(
          'SELECT * FROM obligations WHERE matter_id = $1 ORDER BY due_date ASC',
          [matterId],
        );
        const timelineRes = await client.query(
          'SELECT * FROM timeline_events WHERE matter_id = $1 ORDER BY occurred_at DESC',
          [matterId],
        );
        const linksRes = await client.query(
          `SELECT ml.*, tm.title AS target_title, tm.module AS target_module, tm.reference_code AS target_ref
           FROM matter_links ml
           JOIN matters tm ON tm.id = ml.target_matter_id
           WHERE ml.source_matter_id = $1 OR ml.target_matter_id = $1`,
          [matterId],
        );
        const intakeRes = await client.query(
          `SELECT pid.*, u.email AS submitter_email, u.full_name AS submitter_name
           FROM portal_intake_drops pid
           JOIN users u ON u.id = pid.submitted_by_user_id
           WHERE pid.matter_id = $1
           ORDER BY pid.created_at DESC`,
          [matterId],
        );

        const milestoneById = new Map(
          milestonesRes.rows.map((m) => [
            String(m.id),
            {
              id: String(m.id),
              status: m.status as MilestoneStatus,
              evidenceDocumentVersionId: m.evidence_document_version_id as
                | string
                | null,
            },
          ]),
        );

        const decryptedParties = partiesRes.rows.map((p) => {
          let sensitiveTaxOrRegId: string | null = null;
          if (p.encrypted_tax_or_reg_id) {
            sensitiveTaxOrRegId = this.crypto.decryptForTenant({
              tenantId: actor.tenantId,
              wrappedDek,
              matterId,
              fieldPurpose: 'party_tax_id',
              envelope: String(p.encrypted_tax_or_reg_id),
            });
          }
          return {
            ...p,
            sensitiveTaxOrRegId,
            encrypted_tax_or_reg_id: undefined,
          };
        });

        const evaluatedPaymentStages = stagesRes.rows.map((st) => {
          const prereqIds = (st.prerequisite_milestone_ids as string[]) ?? [];
          const prereqs = prereqIds
            .map((id) => milestoneById.get(id))
            .filter((v): v is NonNullable<typeof v> => Boolean(v));
          const gate = computePaymentStageGate({
            currentStatus: st.status as PaymentStageStatus,
            prerequisiteMilestones: prereqs,
          });

          let escrowInstructions: string | null = null;
          if (st.encrypted_escrow_instructions) {
            escrowInstructions = this.crypto.decryptForTenant({
              tenantId: actor.tenantId,
              wrappedDek,
              matterId,
              fieldPurpose: 'escrow_instructions',
              envelope: String(st.encrypted_escrow_instructions),
            });
          }

          return {
            ...st,
            encrypted_escrow_instructions: undefined,
            escrowInstructions,
            gate,
          };
        });

        return {
          disclaimer: LEGALOS_NON_RELIANCE_DISCLAIMER,
          matter,
          propertyTransaction: propRes.rows[0] ?? null,
          parties: decryptedParties,
          ethicalWalls: wallsRes.rows,
          documents: docsRes.rows,
          documentVersions: versionsRes.rows,
          aiExtractions: aiRes.rows,
          dueDiligenceChecklist: ddRes.rows,
          milestones: milestonesRes.rows,
          paymentStages: evaluatedPaymentStages,
          tasks: tasksRes.rows,
          obligations: obligationsRes.rows,
          timeline: timelineRes.rows,
          crossModuleLinks: linksRes.rows,
          portalIntakeDrops: intakeRes.rows,
        };
      },
    );
  }

  async addEthicalWall(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = EthicalWallRuleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    if (parsed.data.excludedUserId === actor.sub) {
      throw new BadRequestException('Cannot place yourself on an ethical wall.');
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const checkMatter = await client.query(
          'SELECT id FROM matters WHERE id = $1',
          [matterId],
        );
        if (checkMatter.rows.length === 0) {
          throw new NotFoundException('Matter not found.');
        }

        await this.assertActiveTenantMember(
          client,
          actor.tenantId,
          parsed.data.excludedUserId,
        );

        const res = await client.query<{ id: string }>(
          `INSERT INTO matter_ethical_walls (
            tenant_id, matter_id, excluded_user_id, reason, created_by_user_id
          ) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (matter_id, excluded_user_id)
          DO UPDATE SET reason = EXCLUDED.reason
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            parsed.data.excludedUserId,
            parsed.data.reason,
            actor.sub,
          ],
        );

        // Also remove from matter_team_members if present
        await client.query(
          'DELETE FROM matter_team_members WHERE matter_id = $1 AND user_id = $2',
          [matterId, parsed.data.excludedUserId],
        );

        // Walled-off staff stop receiving deadline reminders for this matter.
        await client.query(
          `UPDATE reminder_outbox SET status = 'CANCELLED', last_error = 'RECIPIENT_WALLED_OFF'
            WHERE matter_id = $1 AND recipient_user_id = $2 AND status = 'PENDING'`,
          [matterId, parsed.data.excludedUserId],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'ETHICAL_WALL_ENFORCED',
          entityType: 'matter_ethical_wall',
          entityId: res.rows[0]!.id,
          payload: {
            excludedUserId: parsed.data.excludedUserId,
            reason: parsed.data.reason,
          },
        });

        return { ethicalWallId: res.rows[0]!.id, status: 'ENFORCED' };
      },
    );
  }

  async addRestrictedTeamMember(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = AddTeamMemberSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await this.assertActiveTenantMember(
          client,
          actor.tenantId,
          parsed.data.userId,
        );

        const wallCheck = await client.query(
          'SELECT 1 FROM matter_ethical_walls WHERE matter_id = $1 AND excluded_user_id = $2',
          [matterId, parsed.data.userId],
        );
        if (wallCheck.rows.length > 0) {
          throw new ForbiddenException(
            'ETHICAL_WALL_CONFLICT: User is barred by an active ethical wall on this Matter.',
          );
        }

        await client.query(
          `INSERT INTO matter_team_members (matter_id, tenant_id, user_id, added_by_user_id)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT DO NOTHING`,
          [matterId, actor.tenantId, parsed.data.userId, actor.sub],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'MATTER_TEAM_MEMBER_GRANTED',
          entityType: 'matter',
          entityId: matterId,
          payload: { grantedUserId: parsed.data.userId },
        });
        return { granted: true };
      },
    );
  }

  async addMatterParty(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown & { portalInitialPassword?: string },
  ) {
    const parsed = AddMatterPartySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const email = input.email.toLowerCase().trim();
    const wrappedDek = await this.getTenantWrappedDek(actor.tenantId);

    const encryptedTaxId = input.sensitiveTaxOrRegId
      ? this.crypto.encryptForTenant({
          tenantId: actor.tenantId,
          wrappedDek,
          matterId,
          fieldPurpose: 'party_tax_id',
          plaintext: input.sensitiveTaxOrRegId,
        })
      : null;

    const generatedTempPassword = input.portalInitialPassword
      ? null
      : generateOpaqueToken(24);
    const effectiveInitialPassword =
      input.portalInitialPassword ?? generatedTempPassword!;
    const defaultPwdHash = await hashPassword(effectiveInitialPassword);

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matterCheck = await client.query(
          'SELECT id FROM matters WHERE id = $1',
          [matterId],
        );
        if (matterCheck.rows.length === 0) {
          throw new NotFoundException('Matter not found or access denied.');
        }

        // Unified Client Identity: reuse existing global user if already registered across another firm!
        const existingUser = await client.query<{ id: string }>(
          'SELECT id FROM users WHERE email = $1',
          [email],
        );
        let partyUserId: string;
        let reusedUnifiedIdentity = false;

        if (existingUser.rows[0]) {
          partyUserId = existingUser.rows[0].id;
          reusedUnifiedIdentity = true;
        } else {
          partyUserId = randomUUID();
          const defaultTotp = generateTotpSecret();
          const encryptedTotp = this.crypto.encryptUserTotpSecret(
            partyUserId,
            defaultTotp,
          );
          await client.query(
            `INSERT INTO users (id, email, full_name, password_hash, totp_secret_encrypted, totp_enabled)
             VALUES ($1,$2,$3,$4,$5,false)`,
            [partyUserId, email, input.fullName, defaultPwdHash, encryptedTotp],
          );
        }

        const mpRes = await client.query<{ id: string }>(
          `INSERT INTO matter_parties (
            tenant_id, matter_id, user_id, party_role, organization_name,
            phone_whatsapp, encrypted_tax_or_reg_id, portal_access_enabled,
            can_submit_quarantined_intake, invited_by_user_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT (matter_id, user_id, party_role)
          DO UPDATE SET
            portal_access_enabled = EXCLUDED.portal_access_enabled,
            can_submit_quarantined_intake = EXCLUDED.can_submit_quarantined_intake,
            encrypted_tax_or_reg_id = COALESCE(EXCLUDED.encrypted_tax_or_reg_id, matter_parties.encrypted_tax_or_reg_id)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            partyUserId,
            input.partyRole,
            input.organizationName ?? null,
            input.phoneWhatsapp ?? null,
            encryptedTaxId,
            input.portalAccessEnabled,
            input.canSubmitQuarantinedIntake,
            actor.sub,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'MATTER_PARTY_REGISTERED',
          entityType: 'matter_party',
          entityId: mpRes.rows[0]!.id,
          payload: {
            email,
            partyRole: input.partyRole,
            portalAccessEnabled: input.portalAccessEnabled,
            canSubmitQuarantinedIntake: input.canSubmitQuarantinedIntake,
            reusedUnifiedIdentity,
          },
        });

        return {
          partyId: mpRes.rows[0]!.id,
          userId: partyUserId,
          email,
          partyRole: input.partyRole,
          reusedUnifiedIdentity,
          generatedPortalTemporaryPassword: reusedUnifiedIdentity
            ? null
            : generatedTempPassword,
        };
      },
    );
  }

  /**
   * Sharing anything with portal parties needs party_visibility:grant. When the
   * caller asked for it explicitly they get a 403; when it came from a schema
   * default the item is quietly kept internal.
   */
  private resolveVisibilityForActor(
    actor: WorkspaceClaims,
    rawBody: unknown,
    scope: 'INTERNAL_ONLY' | 'ALL_PORTAL_PARTIES' | 'SELECTED_PARTY_ROLES',
    roles: string[],
  ): { scope: 'INTERNAL_ONLY' | 'ALL_PORTAL_PARTIES' | 'SELECTED_PARTY_ROLES'; roles: string[] } {
    const shares = scope === 'ALL_PORTAL_PARTIES' || (scope === 'SELECTED_PARTY_ROLES' && roles.length > 0);
    if (!shares || hasStaffPermission(actor.staffRole, 'party_visibility:grant')) {
      return { scope, roles };
    }
    const body = (rawBody ?? {}) as Record<string, unknown>;
    if ('visibilityScope' in body || 'visibleToPartyRoles' in body) {
      throw new ForbiddenException(
        `Role ${actor.staffRole} lacks required permission: party_visibility:grant`,
      );
    }
    return { scope: scope === 'SELECTED_PARTY_ROLES' ? scope : 'INTERNAL_ONLY', roles: [] };
  }

  async uploadVaultDocument(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = UploadDocumentSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const visibility = input.parentDocumentId
      ? { scope: input.visibilityScope, roles: input.visibleToPartyRoles as string[] }
      : this.resolveVisibilityForActor(
          actor,
          rawBody,
          input.visibilityScope,
          input.visibleToPartyRoles,
        );
    const bytes = Buffer.from(input.contentBase64, 'base64');

    try {
      validateSafeDocumentPayload({
        fileName: input.fileName,
        mimeType: input.mimeType,
        bytes,
      });
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Unsafe document rejected.',
      );
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        // Verify Matter access before writing WORM file
        const matterCheck = await client.query(
          'SELECT id FROM matters WHERE id = $1',
          [matterId],
        );
        if (matterCheck.rows.length === 0) {
          throw new NotFoundException('Matter not found or access denied.');
        }

        // Lock the parent row first so concurrent new versions serialise on
        // current_version_no, and so a bad parent fails before any vault write.
        let lockedParentVersionNo: number | null = null;
        if (input.parentDocumentId) {
          const lockRes = await client.query<{ current_version_no: number }>(
            'SELECT current_version_no FROM documents WHERE id = $1 AND matter_id = $2 FOR UPDATE',
            [input.parentDocumentId, matterId],
          );
          if (!lockRes.rows[0]) {
            throw new NotFoundException('Parent document not found in Matter.');
          }
          lockedParentVersionNo = lockRes.rows[0].current_version_no;
        }

        const versionId = randomUUID();
        const stored = await this.infra.vault.writeImmutableOriginal({
          tenantId: actor.tenantId,
          matterId,
          versionId,
          bytes,
        });

        // Check exact SHA-256 duplicate in this Matter before inserting new version
        const dupRes = await client.query<{ id: string }>(
          'SELECT id FROM document_versions WHERE matter_id = $1 AND sha256_hex = $2 LIMIT 1',
          [matterId, stored.sha256],
        );
        const duplicateVersionId = dupRes.rows[0]?.id ?? null;

        let documentId = input.parentDocumentId;
        let versionNo = 1;
        let parentVersionId: string | null = null;

        if (documentId) {
          versionNo = (lockedParentVersionNo ?? 0) + 1;

          const prevVer = await client.query<{ id: string }>(
            'SELECT id FROM document_versions WHERE document_id = $1 ORDER BY version_no DESC LIMIT 1',
            [documentId],
          );
          parentVersionId = prevVer.rows[0]?.id ?? null;

          await client.query(
            'UPDATE documents SET current_version_no = $1, updated_at = now() WHERE id = $2',
            [versionNo, documentId],
          );
        } else {
          const newDoc = await client.query<{ id: string }>(
            `INSERT INTO documents (
              tenant_id, matter_id, title, category, current_version_no,
              visibility_scope, visible_to_party_roles, created_by_user_id
            ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
            RETURNING id`,
            [
              actor.tenantId,
              matterId,
              input.title,
              input.category,
              visibility.scope,
              visibility.roles,
              actor.sub,
            ],
          );
          documentId = newDoc.rows[0]!.id;
        }

        await client.query(
          `INSERT INTO document_versions (
            id, tenant_id, matter_id, document_id, version_no,
            file_name, mime_type, byte_size, sha256_hex,
            worm_storage_key, parent_version_id, uploaded_by_user_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            versionId,
            actor.tenantId,
            matterId,
            documentId,
            versionNo,
            input.fileName,
            input.mimeType,
            stored.byteSize,
            stored.sha256,
            stored.wormStorageKey,
            parentVersionId,
            actor.sub,
          ],
        );

        // Run Zero-Retention AI Document Intelligence -> strictly into PENDING_REVIEW quarantine!
        const textForAi =
          input.extractedTextHint ??
          (input.mimeType === 'text/plain' ? bytes.toString('utf8') : '');
        const aiProposal = this.infra.aiAnalyzer.analyzeDocument({
          title: input.title,
          fileName: input.fileName,
          extractedText: textForAi,
        });

        const aiRes = await client.query<{ id: string }>(
          `INSERT INTO ai_extractions (
            tenant_id, matter_id, document_id, document_version_id,
            provider_name, zero_retention_verified, review_status,
            proposed_classification, proposed_summary, proposed_parties,
            proposed_dates, proposed_reference_numbers, proposed_obligations,
            duplicate_of_document_version_id, confidence_score, source_citations
          ) VALUES ($1,$2,$3,$4,$5,true,'PENDING_REVIEW',$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14::jsonb)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            documentId,
            versionId,
            aiProposal.providerName,
            aiProposal.proposedClassification,
            aiProposal.proposedSummary,
            JSON.stringify(aiProposal.proposedParties),
            JSON.stringify(aiProposal.proposedDates),
            JSON.stringify(aiProposal.proposedReferenceNumbers),
            JSON.stringify(aiProposal.proposedObligations),
            duplicateVersionId,
            aiProposal.confidenceScore,
            JSON.stringify(aiProposal.sourceCitations),
          ],
        );

        await client.query(
          `INSERT INTO timeline_events (
            tenant_id, matter_id, event_type, summary, actor_label,
            visibility_scope, visible_to_party_roles
          ) VALUES ($1,$2,'DOCUMENT_VAULTED',$3,$4,$5,$6)`,
          [
            actor.tenantId,
            matterId,
            `Original document "${input.title}" (v${versionNo}) preserved in WORM Vault [SHA-256: ${stored.sha256.slice(0, 12)}...].`,
            actor.email,
            input.visibilityScope,
            input.visibleToPartyRoles,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'DOCUMENT_VAULTED_WORM',
          entityType: 'document_version',
          entityId: versionId,
          evidenceSha256: stored.sha256,
          payload: {
            documentId,
            versionNo,
            fileName: input.fileName,
            visibilityScope: input.visibilityScope,
            duplicateFlagged: Boolean(duplicateVersionId),
            aiExtractionId: aiRes.rows[0]!.id,
            aiReviewStatus: 'PENDING_REVIEW',
          },
        });

        return {
          documentId,
          versionId,
          versionNo,
          sha256: stored.sha256,
          byteSize: stored.byteSize,
          duplicateOfDocumentVersionId: duplicateVersionId,
          aiExtraction: {
            id: aiRes.rows[0]!.id,
            reviewStatus: 'PENDING_REVIEW',
            ...aiProposal,
          },
        };
      },
    );
  }

  async updateDocumentVisibility(
    actor: WorkspaceClaims,
    matterId: string,
    documentId: string,
    rawBody: unknown,
  ) {
    const parsed = UpdateDocVisibilitySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const res = await client.query(
          `UPDATE documents
           SET visibility_scope = $1, visible_to_party_roles = $2, updated_at = now()
           WHERE id = $3 AND matter_id = $4
           RETURNING id`,
          [
            parsed.data.visibilityScope,
            parsed.data.visibleToPartyRoles,
            documentId,
            matterId,
          ],
        );
        if (res.rows.length === 0) {
          throw new NotFoundException('Document not found.');
        }

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'DOCUMENT_VISIBILITY_UPDATED',
          entityType: 'document',
          entityId: documentId,
          payload: parsed.data,
        });
        return { updated: true };
      },
    );
  }

  async downloadVerifiedOriginal(
    actor: WorkspaceClaims,
    matterId: string,
    documentId: string,
    versionId: string,
  ) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const verRes = await client.query<{
          id: string;
          file_name: string;
          mime_type: string;
          sha256_hex: string;
          worm_storage_key: string;
          version_no: number;
        }>(
          `SELECT id, file_name, mime_type, sha256_hex, worm_storage_key, version_no
           FROM document_versions
           WHERE id = $1 AND document_id = $2 AND matter_id = $3`,
          [versionId, documentId, matterId],
        );
        const ver = verRes.rows[0];
        if (!ver) {
          throw new NotFoundException('Document version not found.');
        }

        const bytes = await this.infra.vault.readVerifiedOriginal({
          wormStorageKey: ver.worm_storage_key,
          expectedSha256: ver.sha256_hex,
        });

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'DOCUMENT_DOWNLOADED_VERIFIED',
          entityType: 'document_version',
          entityId: versionId,
          evidenceSha256: ver.sha256_hex,
          payload: { fileName: ver.file_name, versionNo: ver.version_no },
        });

        return {
          versionId: ver.id,
          fileName: ver.file_name,
          mimeType: ver.mime_type,
          versionNo: ver.version_no,
          sha256: ver.sha256_hex,
          chainOfCustodyVerified: true,
          contentBase64: bytes.toString('base64'),
        };
      },
    );
  }

  async reviewAiExtraction(
    actor: WorkspaceClaims,
    matterId: string,
    extractionId: string,
    rawBody: unknown,
  ) {
    const parsed = ReviewAiExtractionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const aiRes = await client.query<{
          id: string;
          document_id: string;
          document_version_id: string;
          review_status: string;
          proposed_classification: string;
          proposed_obligations: Array<{
            title: string;
            dueDateIso: string;
            obligationType: string;
          }>;
        }>(
          'SELECT * FROM ai_extractions WHERE id = $1 AND matter_id = $2 FOR UPDATE',
          [extractionId, matterId],
        );
        const aiRow = aiRes.rows[0];
        if (!aiRow) {
          throw new NotFoundException('AI extraction record not found.');
        }
        if (aiRow.review_status !== 'PENDING_REVIEW') {
          throw new ConflictException(
            `AI_EXTRACTION_ALREADY_REVIEWED: Extraction has already been finalized as ${aiRow.review_status}.`,
          );
        }

        const verHashRes = await client.query<{ sha256_hex: string }>(
          'SELECT sha256_hex FROM document_versions WHERE id = $1',
          [aiRow.document_version_id],
        );
        const evidenceSha256 = verHashRes.rows[0]?.sha256_hex ?? null;

        const finalCategory =
          input.approvedClassification ?? aiRow.proposed_classification;

        const obligationsToMaterialize =
          input.approvedObligations ??
          (isAiExtractionHumanVerified(input.decision)
            ? aiRow.proposed_obligations.map((o) => ({
                title: o.title,
                dueDateIso: o.dueDateIso,
                obligationType: o.obligationType as
                  | 'FILING'
                  | 'RENEWAL'
                  | 'PAYMENT_TERM'
                  | 'DELIVERABLE'
                  | 'CONSENT_EXPIRY'
                  | 'HEARING_DATE',
                reminderChannels: ['EMAIL' as const],
              }))
            : []);

        const approvedPayload = {
          decision: input.decision,
          approvedClassification: finalCategory,
          approvedSummary: input.approvedSummary ?? null,
          approvedParties: input.approvedParties ?? null,
          approvedReferenceNumbers: input.approvedReferenceNumbers ?? null,
          materializedObligationCount: obligationsToMaterialize.length,
        };

        await client.query(
          `UPDATE ai_extractions
           SET review_status = $1,
               approved_payload = $2::jsonb,
               reviewed_by_user_id = $3,
               reviewer_notes = $4,
               reviewed_at = now()
           WHERE id = $5`,
          [
            input.decision,
            JSON.stringify(approvedPayload),
            actor.sub,
            input.reviewerNotes ?? null,
            extractionId,
          ],
        );

        const createdObligationIds: string[] = [];

        if (isAiExtractionHumanVerified(input.decision)) {
          await client.query(
            'UPDATE documents SET category = $1, updated_at = now() WHERE id = $2',
            [finalCategory, aiRow.document_id],
          );

          const matterRefRes = await client.query<{ reference_code: string }>(
            'SELECT reference_code FROM matters WHERE id = $1',
            [matterId],
          );
          const matterReference = matterRefRes.rows[0]?.reference_code ?? matterId;
          for (const ob of obligationsToMaterialize) {
            const obDue = new Date(ob.dueDateIso);
            const obRes = await client.query<{ id: string }>(
              `INSERT INTO obligations (
                tenant_id, matter_id, source_ai_extraction_id, title,
                obligation_type, due_date, reminder_channels,
                evidence_document_version_id, verified_human_origin, created_by_user_id,
                responsible_user_id, status
              ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,true,$9,$9,$10)
              RETURNING id`,
              [
                actor.tenantId,
                matterId,
                extractionId,
                ob.title,
                ob.obligationType,
                ob.dueDateIso,
                ob.reminderChannels,
                aiRow.document_version_id,
                actor.sub,
                obDue.getTime() < Date.now() ? 'OVERDUE' : 'ACTIVE',
              ],
            );
            createdObligationIds.push(obRes.rows[0]!.id);

            // Reminders go into the durable outbox in this same transaction;
            // the reminder worker delivers them after commit.
            await scheduleObligationReminders(client, {
              tenantId: actor.tenantId,
              matterId,
              matterReference,
              obligationId: obRes.rows[0]!.id,
              title: ob.title,
              dueDate: obDue,
              channels: ob.reminderChannels,
              offsetsDays: [...DEFAULT_REMINDER_OFFSETS_DAYS],
              recipientUserId: actor.sub,
            });
          }

          await client.query(
            `INSERT INTO timeline_events (
              tenant_id, matter_id, event_type, summary, actor_label,
              visibility_scope, visible_to_party_roles
            ) VALUES ($1,$2,'AI_EXTRACTION_HUMAN_VERIFIED',$3,$4,'INTERNAL_ONLY','{}'::text[])`,
            [
              actor.tenantId,
              matterId,
              `Human lawyer verified AI document classification (${finalCategory}) and armed ${createdObligationIds.length} obligation(s).`,
              actor.email,
            ],
          );
        }

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: `AI_EXTRACTION_${input.decision}`,
          entityType: 'ai_extraction',
          entityId: extractionId,
          evidenceSha256,
          payload: {
            ...approvedPayload,
            createdObligationIds,
          },
        });

        return {
          extractionId,
          reviewStatus: input.decision,
          createdObligationIds,
        };
      },
    );
  }

  async updateDueDiligenceItem(
    actor: WorkspaceClaims,
    matterId: string,
    itemId: string,
    rawBody: unknown,
  ) {
    const parsed = UpdateDueDiligenceItemSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    if (input.visibilityScope !== undefined || input.visibleToPartyRoles !== undefined) {
      this.resolveVisibilityForActor(
        actor,
        rawBody,
        input.visibilityScope ?? 'SELECTED_PARTY_ROLES',
        input.visibleToPartyRoles ?? [],
      );
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const itemRes = await client.query<{
          id: string;
          code: string;
          title: string;
          requires_evidence_document: boolean;
          evidence_document_version_id: string | null;
          visibility_scope: string;
          visible_to_party_roles: string[];
        }>(
          'SELECT * FROM due_diligence_items WHERE id = $1 AND matter_id = $2',
          [itemId, matterId],
        );
        const item = itemRes.rows[0];
        if (!item) {
          throw new NotFoundException('Due diligence checklist item not found.');
        }

        const effectiveEvidenceId =
          input.evidenceDocumentVersionId ?? item.evidence_document_version_id;

        if (
          input.status === 'VERIFIED' &&
          item.requires_evidence_document &&
          !effectiveEvidenceId
        ) {
          throw new BadRequestException(
            'EVIDENCE_REQUIRED: Cannot mark due diligence search/verification as VERIFIED without attaching a preserved Vault document version.',
          );
        }

        let evidenceSha: string | null = null;
        if (effectiveEvidenceId) {
          const evCheck = await client.query<{ sha256_hex: string }>(
            'SELECT sha256_hex FROM document_versions WHERE id = $1 AND matter_id = $2',
            [effectiveEvidenceId, matterId],
          );
          if (!evCheck.rows[0]) {
            throw new BadRequestException(
              'Attached evidence document version does not belong to this Matter.',
            );
          }
          evidenceSha = evCheck.rows[0].sha256_hex;
        }

        await client.query(
          `UPDATE due_diligence_items
           SET status = $1,
               findings_summary = COALESCE($2, findings_summary),
               evidence_document_version_id = $3,
               verified_by_user_id = CASE WHEN $1 = 'VERIFIED' THEN $4::uuid ELSE verified_by_user_id END,
               verified_at = CASE WHEN $1 = 'VERIFIED' THEN now() ELSE verified_at END,
               visibility_scope = COALESCE($5, visibility_scope),
               visible_to_party_roles = COALESCE($6, visible_to_party_roles)
           WHERE id = $7`,
          [
            input.status,
            input.findingsSummary ?? null,
            effectiveEvidenceId ?? null,
            actor.sub,
            input.visibilityScope ?? null,
            input.visibleToPartyRoles ?? null,
            itemId,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'DUE_DILIGENCE_UPDATED',
          entityType: 'due_diligence_item',
          entityId: itemId,
          evidenceSha256: evidenceSha,
          payload: {
            code: item.code,
            status: input.status,
            evidenceDocumentVersionId: effectiveEvidenceId ?? null,
          },
        });

        return { itemId, status: input.status, evidenceSha256: evidenceSha };
      },
    );
  }

  async createMilestone(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = CreateMilestoneSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const visibility = this.resolveVisibilityForActor(
      actor,
      rawBody,
      input.visibilityScope,
      input.visibleToPartyRoles,
    );

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matterCheck = await client.query(
          'SELECT id FROM matters WHERE id = $1',
          [matterId],
        );
        if (matterCheck.rows.length === 0) {
          throw new NotFoundException('Matter not found or access denied.');
        }

        const res = await client.query<{ id: string }>(
          `INSERT INTO milestones (
            tenant_id, matter_id, title, description, sequence_order,
            due_date, visibility_scope, visible_to_party_roles
          ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            input.title,
            input.description ?? null,
            input.sequenceOrder,
            input.dueDateIso ?? null,
            visibility.scope,
            visibility.roles,
          ],
        );
        return { milestoneId: res.rows[0]!.id };
      },
    );
  }

  async verifyMilestone(
    actor: WorkspaceClaims,
    matterId: string,
    milestoneId: string,
    rawBody: unknown,
  ) {
    const parsed = VerifyMilestoneSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const evCheck = await client.query<{ sha256_hex: string }>(
          'SELECT sha256_hex FROM document_versions WHERE id = $1 AND matter_id = $2',
          [input.evidenceDocumentVersionId, matterId],
        );
        if (!evCheck.rows[0]) {
          throw new BadRequestException(
            'Evidence document version must exist in this Matter Vault.',
          );
        }
        const evidenceSha = evCheck.rows[0].sha256_hex;

        const msRes = await client.query<{
          id: string;
          title: string;
          visibility_scope: string;
          visible_to_party_roles: string[];
        }>(
          `UPDATE milestones
           SET status = 'VERIFIED',
               evidence_document_version_id = $1,
               verification_notes = $2,
               verified_by_user_id = $3,
               verified_at = now()
           WHERE id = $4 AND matter_id = $5 AND status <> 'VERIFIED'
           RETURNING id, title, visibility_scope, visible_to_party_roles`,
          [
            input.evidenceDocumentVersionId,
            input.verificationNotes,
            actor.sub,
            milestoneId,
            matterId,
          ],
        );
        const ms = msRes.rows[0];
        if (!ms) {
          const exists = await client.query(
            'SELECT 1 FROM milestones WHERE id = $1 AND matter_id = $2',
            [milestoneId, matterId],
          );
          if (exists.rows.length > 0) {
            throw new ConflictException(
              'MILESTONE_ALREADY_VERIFIED: This milestone was already verified; its evidence cannot be replaced.',
            );
          }
          throw new NotFoundException('Milestone not found.');
        }

        // Re-evaluate all locked payment stages on this Matter whose prerequisites are now 100% VERIFIED
        const allMilestones = await client.query<{ id: string; status: string }>(
          'SELECT id, status FROM milestones WHERE matter_id = $1',
          [matterId],
        );
        const verifiedSet = new Set(
          allMilestones.rows
            .filter((r) => r.status === 'VERIFIED')
            .map((r) => r.id),
        );

        const stagesRes = await client.query<{
          id: string;
          prerequisite_milestone_ids: string[];
          status: string;
        }>(
          "SELECT id, prerequisite_milestone_ids, status FROM payment_stages WHERE matter_id = $1 AND status = 'LOCKED_PENDING_MILESTONES'",
          [matterId],
        );

        const unlockedStageIds: string[] = [];
        for (const st of stagesRes.rows) {
          const allMet = st.prerequisite_milestone_ids.every((id) =>
            verifiedSet.has(id),
          );
          if (allMet) {
            await client.query(
              "UPDATE payment_stages SET status = 'READY_FOR_PAYMENT' WHERE id = $1",
              [st.id],
            );
            unlockedStageIds.push(st.id);
          }
        }

        await client.query(
          `INSERT INTO timeline_events (
            tenant_id, matter_id, event_type, summary, actor_label,
            visibility_scope, visible_to_party_roles
          ) VALUES ($1,$2,'MILESTONE_VERIFIED',$3,$4,$5,$6)`,
          [
            actor.tenantId,
            matterId,
            `Milestone "${ms.title}" verified with documentary proof [SHA-256: ${evidenceSha.slice(0, 12)}...].`,
            actor.email,
            ms.visibility_scope,
            ms.visible_to_party_roles,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'MILESTONE_VERIFIED',
          entityType: 'milestone',
          entityId: milestoneId,
          evidenceSha256: evidenceSha,
          payload: {
            title: ms.title,
            unlockedStageIds,
          },
        });

        return {
          milestoneId,
          status: 'VERIFIED',
          evidenceSha256: evidenceSha,
          unlockedStageIds,
        };
      },
    );
  }

  async createPaymentStage(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = CreatePaymentStageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const stageVisibility = this.resolveVisibilityForActor(
      actor,
      rawBody,
      'SELECTED_PARTY_ROLES',
      input.visibleToPartyRoles,
    );
    const wrappedDek = await this.getTenantWrappedDek(actor.tenantId);

    const encryptedEscrow = input.escrowOrAccountInstructions
      ? this.crypto.encryptForTenant({
          tenantId: actor.tenantId,
          wrappedDek,
          matterId,
          fieldPurpose: 'escrow_instructions',
          plaintext: input.escrowOrAccountInstructions,
        })
      : null;

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const msRes = await client.query<{ id: string; status: MilestoneStatus }>(
          'SELECT id, status FROM milestones WHERE matter_id = $1 AND id = ANY($2::uuid[])',
          [matterId, input.prerequisiteMilestoneIds],
        );
        if (msRes.rows.length !== input.prerequisiteMilestoneIds.length) {
          throw new BadRequestException(
            'All prerequisiteMilestoneIds must belong to this Matter.',
          );
        }

        const gate = computePaymentStageGate({
          currentStatus: 'LOCKED_PENDING_MILESTONES',
          prerequisiteMilestones: msRes.rows,
        });

        const stRes = await client.query<{ id: string }>(
          `INSERT INTO payment_stages (
            tenant_id, matter_id, stage_name, sequence_order, amount_minor,
            currency, beneficiary_label, encrypted_escrow_instructions,
            prerequisite_milestone_ids, status, visibility_scope, visible_to_party_roles
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::uuid[],$10,'SELECTED_PARTY_ROLES',$11)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            input.stageName,
            input.sequenceOrder,
            input.amountMinor,
            input.currency,
            input.beneficiaryLabel,
            encryptedEscrow,
            input.prerequisiteMilestoneIds,
            gate.effectiveStatus,
            stageVisibility.roles,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'PAYMENT_STAGE_CREATED',
          entityType: 'payment_stage',
          entityId: stRes.rows[0]!.id,
          payload: {
            stageName: input.stageName,
            amountMinor: input.amountMinor,
            currency: input.currency,
            initialStatus: gate.effectiveStatus,
          },
        });

        return {
          paymentStageId: stRes.rows[0]!.id,
          status: gate.effectiveStatus,
          gate,
        };
      },
    );
  }

  async verifyPaymentStage(
    actor: WorkspaceClaims,
    matterId: string,
    stageId: string,
    rawBody: unknown,
  ) {
    const parsed = VerifyPaymentStageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const stRes = await client.query<{
          id: string;
          stage_name: string;
          status: PaymentStageStatus;
          prerequisite_milestone_ids: string[];
        }>(
          'SELECT id, stage_name, status, prerequisite_milestone_ids FROM payment_stages WHERE id = $1 AND matter_id = $2 FOR UPDATE',
          [stageId, matterId],
        );
        const stage = stRes.rows[0];
        if (!stage) throw new NotFoundException('Payment stage not found.');
        if (stage.status === 'LAWYER_VERIFIED') {
          throw new ConflictException(
            'PAYMENT_STAGE_ALREADY_VERIFIED: This tranche was already verified; its evidence cannot be replaced.',
          );
        }

        const msRes = await client.query<{ id: string; status: MilestoneStatus }>(
          'SELECT id, status FROM milestones WHERE matter_id = $1 AND id = ANY($2::uuid[])',
          [matterId, stage.prerequisite_milestone_ids],
        );
        const gate = computePaymentStageGate({
          currentStatus: stage.status,
          prerequisiteMilestones: msRes.rows,
        });
        if (!gate.unlocked) {
          throw new ForbiddenException(
            'MILESTONE_GATE_LOCKED: Cannot verify payment tranche before all prerequisite legal milestones are VERIFIED.',
          );
        }

        const docCheck = await client.query<{ sha256_hex: string }>(
          'SELECT sha256_hex FROM document_versions WHERE id = $1 AND matter_id = $2',
          [parsed.data.receiptDocumentVersionId, matterId],
        );
        if (!docCheck.rows[0]) {
          throw new BadRequestException(
            'Receipt document version not found in Matter Vault.',
          );
        }

        await client.query(
          `UPDATE payment_stages
           SET status = 'LAWYER_VERIFIED',
               receipt_document_version_id = $1,
               verified_by_user_id = $2,
               verified_at = now()
           WHERE id = $3`,
          [parsed.data.receiptDocumentVersionId, actor.sub, stageId],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'PAYMENT_STAGE_VERIFIED',
          entityType: 'payment_stage',
          entityId: stageId,
          evidenceSha256: docCheck.rows[0].sha256_hex,
          payload: { stageName: stage.stage_name },
        });

        return {
          paymentStageId: stageId,
          status: 'LAWYER_VERIFIED',
          evidenceSha256: docCheck.rows[0].sha256_hex,
        };
      },
    );
  }

  async reviewPortalIntakeDrop(
    actor: WorkspaceClaims,
    matterId: string,
    dropId: string,
    rawBody: unknown,
  ) {
    const parsed = ReviewPortalIntakeSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;

    if (
      input.visibilityScope !== 'INTERNAL_ONLY' &&
      !hasStaffPermission(actor.staffRole, 'party_visibility:grant')
    ) {
      throw new ForbiddenException(
        'Role lacks party_visibility:grant permission to expose promoted intake documents externally.',
      );
    }

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const dropRes = await client.query<{
          id: string;
          title: string;
          file_name: string;
          mime_type: string;
          sha256_hex: string;
          quarantine_storage_key: string;
          linked_payment_stage_id: string | null;
          status: string;
        }>(
          'SELECT * FROM portal_intake_drops WHERE id = $1 AND matter_id = $2 FOR UPDATE',
          [dropId, matterId],
        );
        const drop = dropRes.rows[0];
        if (!drop) throw new NotFoundException('Quarantined drop not found.');
        if (drop.status !== 'QUARANTINED_PENDING_REVIEW') {
          throw new BadRequestException('Intake drop was already reviewed.');
        }

        if (input.decision === 'REJECTED') {
          await client.query(
            `UPDATE portal_intake_drops
             SET status = 'REJECTED', reviewed_by_user_id = $1, reviewed_at = now()
             WHERE id = $2`,
            [actor.sub, dropId],
          );
          await this.audit.appendEvent(client, {
            tenantId: actor.tenantId,
            matterId,
            actorUserId: actor.sub,
            actorMode: 'WORKSPACE',
            action: 'PORTAL_INTAKE_REJECTED',
            entityType: 'portal_intake_drop',
            entityId: dropId,
            evidenceSha256: drop.sha256_hex,
            payload: { fileName: drop.file_name },
          });
          return { dropId, status: 'REJECTED' };
        }

        // Verify SHA-256 of quarantined bytes & promote unaltered into WORM Vault
        const bytes = await this.infra.vault.readQuarantinedIntake({
          quarantineStorageKey: drop.quarantine_storage_key,
          expectedSha256: drop.sha256_hex,
        });

        const versionId = randomUUID();
        const worm = await this.infra.vault.writeImmutableOriginal({
          tenantId: actor.tenantId,
          matterId,
          versionId,
          bytes,
        });

        const docRes = await client.query<{ id: string }>(
          `INSERT INTO documents (
            tenant_id, matter_id, title, category, current_version_no,
            visibility_scope, visible_to_party_roles, created_by_user_id
          ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            drop.title,
            input.category,
            input.visibilityScope,
            input.visibleToPartyRoles,
            actor.sub,
          ],
        );
        const docId = docRes.rows[0]!.id;

        await client.query(
          `INSERT INTO document_versions (
            id, tenant_id, matter_id, document_id, version_no,
            file_name, mime_type, byte_size, sha256_hex,
            worm_storage_key, uploaded_by_user_id
          ) VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10)`,
          [
            versionId,
            actor.tenantId,
            matterId,
            docId,
            drop.file_name,
            drop.mime_type,
            worm.byteSize,
            worm.sha256,
            worm.wormStorageKey,
            actor.sub,
          ],
        );

        // Enqueue promoted external document into quarantined AI review bench as well
        const aiProposal = this.infra.aiAnalyzer.analyzeDocument({
          title: drop.title,
          fileName: drop.file_name,
          extractedText:
            drop.mime_type === 'text/plain' ? bytes.toString('utf8') : '',
        });
        await client.query(
          `INSERT INTO ai_extractions (
            tenant_id, matter_id, document_id, document_version_id,
            provider_name, zero_retention_verified, review_status,
            proposed_classification, proposed_summary, proposed_parties,
            proposed_dates, proposed_reference_numbers, proposed_obligations,
            confidence_score, source_citations
          ) VALUES ($1,$2,$3,$4,$5,true,'PENDING_REVIEW',$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13::jsonb)`,
          [
            actor.tenantId,
            matterId,
            docId,
            versionId,
            aiProposal.providerName,
            aiProposal.proposedClassification,
            aiProposal.proposedSummary,
            JSON.stringify(aiProposal.proposedParties),
            JSON.stringify(aiProposal.proposedDates),
            JSON.stringify(aiProposal.proposedReferenceNumbers),
            JSON.stringify(aiProposal.proposedObligations),
            aiProposal.confidenceScore,
            JSON.stringify(aiProposal.sourceCitations),
          ],
        );

        await client.query(
          `UPDATE portal_intake_drops
           SET status = 'PROMOTED_TO_VAULT',
               promoted_document_version_id = $1,
               reviewed_by_user_id = $2,
               reviewed_at = now()
           WHERE id = $3`,
          [versionId, actor.sub, dropId],
        );

        if (drop.linked_payment_stage_id) {
          await client.query(
            `UPDATE payment_stages
             SET status = CASE WHEN status = 'READY_FOR_PAYMENT' THEN 'PROOF_SUBMITTED' ELSE status END,
                 receipt_document_version_id = $1
             WHERE id = $2 AND matter_id = $3`,
            [versionId, drop.linked_payment_stage_id, matterId],
          );
        }

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'PORTAL_INTAKE_PROMOTED_TO_WORM_VAULT',
          entityType: 'portal_intake_drop',
          entityId: dropId,
          evidenceSha256: worm.sha256,
          payload: { promotedDocumentId: docId, promotedVersionId: versionId },
        });

        return {
          dropId,
          status: 'PROMOTED_TO_VAULT',
          promotedDocumentId: docId,
          promotedVersionId: versionId,
          sha256: worm.sha256,
        };
      },
    );
  }

  async createTask(
    actor: WorkspaceClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = CreateTaskSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const matterCheck = await client.query(
          'SELECT id FROM matters WHERE id = $1',
          [matterId],
        );
        if (matterCheck.rows.length === 0) {
          throw new NotFoundException('Matter not found or access denied.');
        }

        if (input.assigneeUserId) {
          await this.assertActiveTenantMember(
            client,
            actor.tenantId,
            input.assigneeUserId,
          );
        }

        const res = await client.query<{ id: string }>(
          `INSERT INTO tasks (
            tenant_id, matter_id, title, assignee_user_id, due_date,
            requires_partner_approval, created_by_user_id
          ) VALUES ($1,$2,$3,$4,$5::timestamptz,$6,$7)
          RETURNING id`,
          [
            actor.tenantId,
            matterId,
            input.title,
            input.assigneeUserId ?? null,
            input.dueDateIso ?? null,
            input.requiresPartnerApproval,
            actor.sub,
          ],
        );
        return { taskId: res.rows[0]!.id };
      },
    );
  }

  async createCrossModuleHandoff(
    actor: WorkspaceClaims,
    sourceMatterId: string,
    rawBody: unknown,
  ) {
    const parsed = CreateCrossModuleLinkSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    await this.assertModuleEntitled(actor.tenantId, input.targetModule);

    const wrappedDek = await this.getTenantWrappedDek(actor.tenantId);

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const srcRes = await client.query<{
          jurisdiction: string;
          currency: string;
          module: string;
          is_restricted: boolean;
        }>(
          'SELECT jurisdiction, currency, module, is_restricted FROM matters WHERE id = $1 FOR UPDATE',
          [sourceMatterId],
        );
        if (!srcRes.rows[0]) {
          throw new NotFoundException('Source matter not found.');
        }
        const expectedFlow = CROSS_MODULE_FLOWS[input.linkType];
        if (
          srcRes.rows[0].module !== expectedFlow.from ||
          input.targetModule !== expectedFlow.to
        ) {
          throw new BadRequestException(
            `INVALID_HANDOFF_FLOW: ${input.linkType} must go from ${expectedFlow.from} to ${expectedFlow.to}.`,
          );
        }

        const dupRef = await client.query(
          'SELECT 1 FROM matters WHERE tenant_id = $1 AND reference_code = $2',
          [actor.tenantId, input.newMatterReferenceCode],
        );
        if (dupRef.rows.length > 0) {
          throw new ConflictException(
            `DUPLICATE_MATTER_REFERENCE: Reference code "${input.newMatterReferenceCode}" already exists in this workspace.`,
          );
        }

        const newMatterRes = await client.query<{ id: string }>(
          `INSERT INTO matters (
            tenant_id, reference_code, title, module, jurisdiction, currency,
            is_restricted, lead_lawyer_user_id, created_by_user_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
          RETURNING id`,
          [
            actor.tenantId,
            input.newMatterReferenceCode,
            input.newMatterTitle,
            input.targetModule,
            srcRes.rows[0].jurisdiction,
            srcRes.rows[0].currency,
            srcRes.rows[0].is_restricted,
            actor.sub,
          ],
        );
        const targetMatterId = newMatterRes.rows[0]!.id;

        await client.query(
          `INSERT INTO matter_team_members (matter_id, tenant_id, user_id, added_by_user_id)
           VALUES ($1,$2,$3,$3)`,
          [targetMatterId, actor.tenantId, actor.sub],
        );

        // The new matter inherits the source's confidentiality: same restricted
        // team and every ethical wall, so a handoff never widens who can see it.
        await client.query(
          `INSERT INTO matter_team_members (matter_id, tenant_id, user_id, added_by_user_id)
           SELECT $1, tenant_id, user_id, $3 FROM matter_team_members
            WHERE matter_id = $2
           ON CONFLICT (matter_id, user_id) DO NOTHING`,
          [targetMatterId, sourceMatterId, actor.sub],
        );
        await client.query(
          `INSERT INTO matter_ethical_walls (tenant_id, matter_id, excluded_user_id, reason, created_by_user_id)
           SELECT tenant_id, $1, excluded_user_id, reason || ' (inherited via handoff)', $3
             FROM matter_ethical_walls WHERE matter_id = $2
           ON CONFLICT (matter_id, excluded_user_id) DO NOTHING`,
          [targetMatterId, sourceMatterId, actor.sub],
        );

        // Carry over active parties seamlessly & re-bind encrypted PII to targetMatterId AAD!
        const srcParties = await client.query<{
          user_id: string;
          party_role: string;
          organization_name: string | null;
          phone_whatsapp: string | null;
          encrypted_tax_or_reg_id: string | null;
          portal_access_enabled: boolean;
          can_submit_quarantined_intake: boolean;
        }>('SELECT * FROM matter_parties WHERE matter_id = $1', [
          sourceMatterId,
        ]);

        for (const sp of srcParties.rows) {
          let reEncryptedTaxId: string | null = null;
          if (sp.encrypted_tax_or_reg_id) {
            const plainTax = this.crypto.decryptForTenant({
              tenantId: actor.tenantId,
              wrappedDek,
              matterId: sourceMatterId,
              fieldPurpose: 'party_tax_id',
              envelope: sp.encrypted_tax_or_reg_id,
            });
            reEncryptedTaxId = this.crypto.encryptForTenant({
              tenantId: actor.tenantId,
              wrappedDek,
              matterId: targetMatterId,
              fieldPurpose: 'party_tax_id',
              plaintext: plainTax,
            });
          }

          await client.query(
            `INSERT INTO matter_parties (
              tenant_id, matter_id, user_id, party_role, organization_name,
              phone_whatsapp, encrypted_tax_or_reg_id, portal_access_enabled,
              can_submit_quarantined_intake, invited_by_user_id
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              actor.tenantId,
              targetMatterId,
              sp.user_id,
              sp.party_role,
              sp.organization_name,
              sp.phone_whatsapp,
              reEncryptedTaxId,
              sp.portal_access_enabled,
              sp.can_submit_quarantined_intake,
              actor.sub,
            ],
          );
        }

        // Carry over explicitly selected documents with preserved WORM SHA-256 provenance
        const carriedDocumentIds: string[] = [];
        for (const srcDocId of input.carryOverDocumentIds) {
          const srcDocRes = await client.query<{
            id: string;
            title: string;
            category: string;
            visibility_scope: string;
            visible_to_party_roles: string[];
          }>('SELECT * FROM documents WHERE id = $1 AND matter_id = $2', [
            srcDocId,
            sourceMatterId,
          ]);
          const srcDoc = srcDocRes.rows[0];
          if (!srcDoc) continue;

          const srcVerRes = await client.query<{
            file_name: string;
            mime_type: string;
            sha256_hex: string;
            worm_storage_key: string;
          }>(
            `SELECT file_name, mime_type, sha256_hex, worm_storage_key
             FROM document_versions
             WHERE document_id = $1
             ORDER BY version_no DESC
             LIMIT 1`,
            [srcDocId],
          );
          const srcVer = srcVerRes.rows[0];
          if (!srcVer) continue;

          const verifiedBytes = await this.infra.vault.readVerifiedOriginal({
            wormStorageKey: srcVer.worm_storage_key,
            expectedSha256: srcVer.sha256_hex,
          });
          const newVerId = randomUUID();
          const newWorm = await this.infra.vault.writeImmutableOriginal({
            tenantId: actor.tenantId,
            matterId: targetMatterId,
            versionId: newVerId,
            bytes: verifiedBytes,
          });

          const createdDocRes = await client.query<{ id: string }>(
            `INSERT INTO documents (
              tenant_id, matter_id, title, category, current_version_no,
              visibility_scope, visible_to_party_roles, created_by_user_id
            ) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
            RETURNING id`,
            [
              actor.tenantId,
              targetMatterId,
              srcDoc.title,
              srcDoc.category,
              srcDoc.visibility_scope,
              srcDoc.visible_to_party_roles,
              actor.sub,
            ],
          );
          const newDocId = createdDocRes.rows[0]!.id;
          await client.query(
            `INSERT INTO document_versions (
              id, tenant_id, matter_id, document_id, version_no,
              file_name, mime_type, byte_size, sha256_hex,
              worm_storage_key, uploaded_by_user_id
            ) VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10)`,
            [
              newVerId,
              actor.tenantId,
              targetMatterId,
              newDocId,
              srcVer.file_name,
              srcVer.mime_type,
              newWorm.byteSize,
              newWorm.sha256,
              newWorm.wormStorageKey,
              actor.sub,
            ],
          );
          carriedDocumentIds.push(newDocId);
        }

        await client.query(
          `INSERT INTO matter_links (
            tenant_id, source_matter_id, target_matter_id, link_type, created_by_user_id
          ) VALUES ($1,$2,$3,$4,$5)`,
          [
            actor.tenantId,
            sourceMatterId,
            targetMatterId,
            input.linkType,
            actor.sub,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          matterId: sourceMatterId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'CROSS_MODULE_HANDOFF_CREATED',
          entityType: 'matter_link',
          entityId: `${sourceMatterId}->${targetMatterId}`,
          payload: {
            linkType: input.linkType,
            targetModule: input.targetModule,
            targetMatterId,
          },
        });

        return {
          sourceMatterId,
          targetMatterId,
          targetModule: input.targetModule,
          linkType: input.linkType,
          carriedDocumentIds,
        };
      },
    );
  }

  async getPropertyStatusBoard(actor: WorkspaceClaims) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const itemsRes = await client.query(
          `SELECT
            dd.*,
            m.title AS matter_title,
            m.reference_code AS matter_reference_code,
            pt.property_address,
            pt.state_or_region
           FROM due_diligence_items dd
           JOIN matters m ON m.id = dd.matter_id
           LEFT JOIN property_transactions pt ON pt.matter_id = m.id
           WHERE m.module = 'PROPERTY'
           ORDER BY dd.created_at DESC, dd.code ASC`,
        );
        return {
          summary: {
            totalChecks: itemsRes.rows.length,
            pendingOrInProgress: itemsRes.rows.filter(
              (r) => r.status === 'PENDING' || r.status === 'IN_PROGRESS',
            ).length,
            issuesFlagged: itemsRes.rows.filter(
              (r) => r.status === 'ISSUE_FLAGGED',
            ).length,
            verified: itemsRes.rows.filter((r) => r.status === 'VERIFIED')
              .length,
          },
          boardItems: itemsRes.rows,
        };
      },
    );
  }
}

@Controller('api/v1')
export class MattersController {
  constructor(private readonly matters: MattersService) {}

  @RequirePermissions('matter:create')
  @Post('matters')
  createMatter(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Body() body: unknown,
  ) {
    return this.matters.createMatter(user, body);
  }

  @RequirePermissions('matter:read')
  @Get('matters')
  listMatters(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.matters.listMatters(user);
  }

  @RequirePermissions('matter:read')
  @Get('property/status-board')
  propertyStatusBoard(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.matters.getPropertyStatusBoard(user);
  }

  @RequirePermissions('matter:read')
  @Get('matters/:matterId')
  getMatter(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
  ) {
    return this.matters.getMatterDossier(user, matterId);
  }

  @RequirePermissions('ethical_wall:manage')
  @Post('matters/:matterId/ethical-walls')
  addEthicalWall(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.addEthicalWall(user, matterId, body);
  }

  @RequirePermissions('matter:restrict')
  @Post('matters/:matterId/team-members')
  addTeamMember(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.addRestrictedTeamMember(user, matterId, body);
  }

  @RequirePermissions('party:manage')
  @Post('matters/:matterId/parties')
  addParty(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.addMatterParty(
      user,
      matterId,
      body as Record<string, unknown>,
    );
  }

  @RequirePermissions('vault:upload')
  @Post('matters/:matterId/documents')
  uploadDocument(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.uploadVaultDocument(user, matterId, body);
  }

  @RequirePermissions('party_visibility:grant')
  @Patch('matters/:matterId/documents/:documentId/visibility')
  updateVisibility(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Body() body: unknown,
  ) {
    return this.matters.updateDocumentVisibility(
      user,
      matterId,
      documentId,
      body,
    );
  }

  @RequirePermissions('vault:read')
  @Get('matters/:matterId/documents/:documentId/versions/:versionId/download')
  downloadOriginal(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    return this.matters.downloadVerifiedOriginal(
      user,
      matterId,
      documentId,
      versionId,
    );
  }

  @RequirePermissions('ai:review_verify')
  @Post('matters/:matterId/ai-extractions/:extractionId/review')
  reviewAiExtraction(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('extractionId', ParseUUIDPipe) extractionId: string,
    @Body() body: unknown,
  ) {
    return this.matters.reviewAiExtraction(user, matterId, extractionId, body);
  }

  @RequirePermissions('matter:update')
  @Patch('matters/:matterId/due-diligence/:itemId')
  updateDueDiligence(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: unknown,
  ) {
    return this.matters.updateDueDiligenceItem(user, matterId, itemId, body);
  }

  @RequirePermissions('matter:update')
  @Post('matters/:matterId/milestones')
  createMilestone(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.createMilestone(user, matterId, body);
  }

  @RequirePermissions('milestone:verify')
  @Post('matters/:matterId/milestones/:milestoneId/verify')
  verifyMilestone(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('milestoneId', ParseUUIDPipe) milestoneId: string,
    @Body() body: unknown,
  ) {
    return this.matters.verifyMilestone(user, matterId, milestoneId, body);
  }

  @RequirePermissions('payment_stage:manage')
  @Post('matters/:matterId/payment-stages')
  createPaymentStage(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.createPaymentStage(user, matterId, body);
  }

  @RequirePermissions('payment_stage:verify')
  @Post('matters/:matterId/payment-stages/:stageId/verify')
  verifyPaymentStage(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('stageId', ParseUUIDPipe) stageId: string,
    @Body() body: unknown,
  ) {
    return this.matters.verifyPaymentStage(user, matterId, stageId, body);
  }

  @RequirePermissions('portal_intake:review')
  @Post('matters/:matterId/intake-drops/:dropId/review')
  reviewIntakeDrop(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('dropId', ParseUUIDPipe) dropId: string,
    @Body() body: unknown,
  ) {
    return this.matters.reviewPortalIntakeDrop(user, matterId, dropId, body);
  }

  @RequirePermissions('task:manage')
  @Post('matters/:matterId/tasks')
  createTask(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.createTask(user, matterId, body);
  }

  @RequirePermissions('matter:create')
  @Post('matters/:matterId/cross-module-handoff')
  crossModuleHandoff(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.matters.createCrossModuleHandoff(user, matterId, body);
  }
}

@Module({
  controllers: [MattersController],
  providers: [MattersService],
  exports: [MattersService],
})
export class MattersModule {}
