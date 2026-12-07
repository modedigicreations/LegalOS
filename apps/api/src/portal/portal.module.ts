import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { validateSafeDocumentPayload } from '@legalos/adapters';
import {
  LEGALOS_NON_RELIANCE_DISCLAIMER,
  SubmitPortalIntakeDropSchema,
  computePaymentStageGate,
  type MilestoneStatus,
  type PaymentStageStatus,
} from '@legalos/contracts';
import { withPortalContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  CurrentPortalUser,
  DbService,
  InfrastructureService,
  PortalOnly,
  type PortalClaims,
  RateLimiterService,
} from '../security/security.module.js';

@Injectable()
export class PortalService {
  constructor(
    private readonly db: DbService,
    private readonly crypto: CryptoService,
    private readonly infra: InfrastructureService,
    private readonly audit: AuditLedgerService,
    private readonly rateLimiter: RateLimiterService,
  ) {}

  async listAuthorizedMatters(portalUser: PortalClaims) {
    return withPortalContext(
      this.db.pool,
      { userId: portalUser.sub },
      async (client) => {
        const res = await client.query<{
          id: string;
          tenant_id: string;
          reference_code: string;
          title: string;
          module: string;
          status: string;
          jurisdiction: string;
          currency: string;
          created_at: Date;
          tenant_name: string;
          tenant_type: string;
          party_roles: string[];
          can_submit_intake: boolean;
        }>(
          `SELECT
            m.id,
            m.tenant_id,
            m.reference_code,
            m.title,
            m.module,
            m.status,
            m.jurisdiction,
            m.currency,
            m.created_at,
            t.name AS tenant_name,
            t.tenant_type,
            array_agg(mp.party_role ORDER BY mp.party_role) AS party_roles,
            bool_or(mp.can_submit_quarantined_intake) AS can_submit_intake
           FROM matters m
           JOIN tenants t ON t.id = m.tenant_id
           JOIN matter_parties mp ON mp.matter_id = m.id
           WHERE mp.user_id = $1 AND mp.portal_access_enabled = true
           GROUP BY m.id, t.name, t.tenant_type
           ORDER BY m.created_at DESC`,
          [portalUser.sub],
        );

        return {
          disclaimer: LEGALOS_NON_RELIANCE_DISCLAIMER,
          unifiedPortalAccount: portalUser.email,
          matterCount: res.rows.length,
          matters: res.rows,
        };
      },
    );
  }

  async getPortalMatterView(portalUser: PortalClaims, matterId: string) {
    return withPortalContext(
      this.db.pool,
      { userId: portalUser.sub },
      async (client) => {
        // PostgreSQL RLS enforces can_portal_access_matter(id)
        const matterRes = await client.query<{
          id: string;
          tenant_id: string;
          reference_code: string;
          title: string;
          module: string;
          status: string;
          jurisdiction: string;
          currency: string;
        }>(
          // Internal matter description (strategy notes) never leaves the firm.
          `SELECT id, tenant_id, reference_code, title, module, status, jurisdiction, currency
           FROM matters
           WHERE id = $1`,
          [matterId],
        );
        const matter = matterRes.rows[0];
        if (!matter) {
          throw new NotFoundException(
            'Matter not found or not shared with your portal account.',
          );
        }

        const tenantInfoRes = await client.query<{
          name: string;
          wrapped_dek: string;
        }>('SELECT name, wrapped_dek FROM tenants WHERE id = $1', [
          matter.tenant_id,
        ]);
        const tenantInfo = tenantInfoRes.rows[0]!;

        // All queries below are automatically filtered by PostgreSQL RLS per party role!
        const myPartiesRes = await client.query<{
          party_role: string;
          can_submit_quarantined_intake: boolean;
        }>(
          'SELECT party_role, can_submit_quarantined_intake FROM matter_parties WHERE matter_id = $1',
          [matterId],
        );
        const propRes = await client.query(
          `SELECT property_address, title_type, title_reference_number,
                  survey_plan_number, local_government_area, state_or_region,
                  agreed_purchase_price_minor, currency
           FROM property_transactions
           WHERE matter_id = $1`,
          [matterId],
        );
        const ddRes = await client.query(
          `SELECT id, code, title, category, authority_or_registry,
                  status, findings_summary, evidence_document_version_id, verified_at
           FROM due_diligence_items
           WHERE matter_id = $1
           ORDER BY code ASC`,
          [matterId],
        );
        const milestonesRes = await client.query(
          `SELECT id, title, description, sequence_order, status,
                  due_date, evidence_document_version_id, verification_notes, verified_at
           FROM milestones
           WHERE matter_id = $1
           ORDER BY sequence_order ASC`,
          [matterId],
        );
        const stagesRes = await client.query(
          `SELECT id, stage_name, sequence_order, amount_minor, currency,
                  beneficiary_label, encrypted_escrow_instructions,
                  prerequisite_milestone_ids, status, verified_at
           FROM payment_stages
           WHERE matter_id = $1
           ORDER BY sequence_order ASC`,
          [matterId],
        );
        const docsRes = await client.query(
          `SELECT d.id, d.title, d.category, d.current_version_no, d.updated_at,
                  dv.id AS latest_version_id, dv.file_name, dv.mime_type,
                  dv.byte_size, dv.sha256_hex
           FROM documents d
           LEFT JOIN LATERAL (
             SELECT id, file_name, mime_type, byte_size, sha256_hex
             FROM document_versions
             WHERE document_id = d.id
             ORDER BY version_no DESC
             LIMIT 1
           ) dv ON true
           WHERE d.matter_id = $1
           ORDER BY d.updated_at DESC`,
          [matterId],
        );
        const timelineRes = await client.query(
          `SELECT id, event_type, summary, occurred_at
           FROM timeline_events
           WHERE matter_id = $1
           ORDER BY occurred_at DESC`,
          [matterId],
        );
        // Court dates the firm shared. Internal counsel notes and adjournment
        // reasons are never selected here.
        const courtRes = await client.query(
          `SELECT h.id, to_char(h.hearing_date, 'YYYY-MM-DD') AS hearing_date,
                  to_char(h.hearing_time, 'HH24:MI') AS hearing_time, h.purpose, h.status, h.outcome,
                  h.client_summary, c.suit_number, c.court_name, c.division, c.courtroom
             FROM court_hearings h JOIN court_cases c ON c.id = h.case_id
            WHERE h.matter_id = $1
            ORDER BY h.hearing_date DESC
            LIMIT 100`,
          [matterId],
        );
        // Money the firm holds for this client: posted movements only, never
        // internal approval notes or who approved what.
        const moneyRes = await client.query<{
          id: string;
          entry_date: string;
          entry_type: string;
          direction: 'IN' | 'OUT';
          amount_minor: string;
          currency: string;
          counterparty: string;
          purpose: string;
        }>(
          `SELECT id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date, entry_type, direction, amount_minor, currency,
                  counterparty, purpose
             FROM client_money_entries
            WHERE matter_id = $1 AND status = 'POSTED'
            ORDER BY entry_date, created_at`,
          [matterId],
        );
        const heldByCurrency = new Map<string, number>();
        const clientMoney = moneyRes.rows.map((r) => {
          const amount = Number(r.amount_minor);
          const running = (heldByCurrency.get(r.currency) ?? 0) + (r.direction === 'IN' ? amount : -amount);
          heldByCurrency.set(r.currency, running);
          return {
            id: r.id,
            entryDate: r.entry_date,
            entryType: r.entry_type,
            direction: r.direction,
            amountMinor: amount,
            currency: r.currency,
            counterparty: r.counterparty,
            purpose: r.purpose,
            balanceAfterMinor: running,
          };
        });
        const dropsRes = await client.query(
          `SELECT id, title, file_name, purpose, sha256_hex, status, created_at, reviewed_at
           FROM portal_intake_drops
           WHERE matter_id = $1
           ORDER BY created_at DESC`,
          [matterId],
        );

        const visibleMilestoneMap = new Map(
          milestonesRes.rows.map((m) => [
            String(m.id),
            {
              id: String(m.id),
              status: m.status as MilestoneStatus,
            },
          ]),
        );

        const portalPaymentStages = [];
        for (const st of stagesRes.rows) {
          const prereqIds = (st.prerequisite_milestone_ids as string[]) ?? [];
          // SECURITY DEFINER check evaluates true/false across ALL prerequisite milestones
          // (including INTERNAL_ONLY partner sign-offs) without leaking hidden milestone UUIDs!
          const gateCheckRes = await client.query<{ all_verified: boolean }>(
            'SELECT are_stage_prerequisites_verified($1, $2::uuid[]) AS all_verified',
            [matterId, prereqIds],
          );
          const unlocked = Boolean(gateCheckRes.rows[0]?.all_verified);

          const effectiveStatus: PaymentStageStatus = !unlocked
            ? 'LOCKED_PENDING_MILESTONES'
            : (st.status as PaymentStageStatus) === 'LOCKED_PENDING_MILESTONES'
              ? 'READY_FOR_PAYMENT'
              : (st.status as PaymentStageStatus);

          const visibleBlockingMilestoneIds = prereqIds.filter((id) => {
            const vis = visibleMilestoneMap.get(id);
            return vis !== undefined && vis.status !== 'VERIFIED';
          });

          // Security safeguard: escrow instructions are ONLY decrypted & disclosed once all prerequisite milestones are VERIFIED!
          let escrowInstructions: string | null = null;
          if (unlocked && st.encrypted_escrow_instructions) {
            escrowInstructions = this.crypto.decryptForTenant({
              tenantId: matter.tenant_id,
              wrappedDek: tenantInfo.wrapped_dek,
              matterId,
              fieldPurpose: 'escrow_instructions',
              envelope: String(st.encrypted_escrow_instructions),
            });
          }

          portalPaymentStages.push({
            id: st.id,
            stageName: st.stage_name,
            sequenceOrder: st.sequence_order,
            amountMinor: Number(st.amount_minor),
            currency: st.currency,
            beneficiaryLabel: st.beneficiary_label,
            status: effectiveStatus,
            unlockedForPayment: unlocked,
            blockingMilestoneIds: visibleBlockingMilestoneIds,
            escrowInstructions,
            verifiedAt: st.verified_at,
          });
        }

        return {
          disclaimer: LEGALOS_NON_RELIANCE_DISCLAIMER,
          workspaceName: tenantInfo.name,
          myPartyRoles: myPartiesRes.rows.map((r) => r.party_role),
          canSubmitQuarantinedIntake: myPartiesRes.rows.some(
            (r) => r.can_submit_quarantined_intake,
          ),
          matter: {
            id: matter.id,
            reference_code: matter.reference_code,
            title: matter.title,
            module: matter.module,
            status: matter.status,
            jurisdiction: matter.jurisdiction,
            currency: matter.currency,
          },
          propertyTransaction: propRes.rows[0] ?? null,
          dueDiligenceChecklist: ddRes.rows,
          milestones: milestonesRes.rows,
          paymentStages: portalPaymentStages,
          sharedDocuments: docsRes.rows,
          timeline: timelineRes.rows,
          myIntakeSubmissions: dropsRes.rows,
          courtDates: courtRes.rows,
          clientMoney: {
            entries: clientMoney.reverse(),
            held: [...heldByCurrency].map(([currency, balanceMinor]) => ({ currency, balanceMinor })),
          },
        };
      },
    );
  }

  async downloadSharedDocument(
    portalUser: PortalClaims,
    matterId: string,
    documentId: string,
  ) {
    return withPortalContext(
      this.db.pool,
      { userId: portalUser.sub },
      async (client) => {
        // RLS enforces document & version visibility for this specific party role!
        const docRes = await client.query<{
          id: string;
          tenant_id: string;
          title: string;
        }>('SELECT id, tenant_id, title FROM documents WHERE id = $1 AND matter_id = $2', [
          documentId,
          matterId,
        ]);
        const doc = docRes.rows[0];
        if (!doc) {
          throw new NotFoundException(
            'Document not found or not shared with your party role.',
          );
        }

        const verRes = await client.query<{
          id: string;
          version_no: number;
          file_name: string;
          mime_type: string;
          sha256_hex: string;
          worm_storage_key: string;
        }>(
          `SELECT id, version_no, file_name, mime_type, sha256_hex, worm_storage_key
           FROM document_versions
           WHERE document_id = $1
           ORDER BY version_no DESC
           LIMIT 1`,
          [documentId],
        );
        const ver = verRes.rows[0];
        if (!ver) {
          throw new NotFoundException('Document version unavailable.');
        }

        const bytes = await this.infra.vault.readVerifiedOriginal({
          wormStorageKey: ver.worm_storage_key,
          expectedSha256: ver.sha256_hex,
        });

        await this.audit.appendEvent(client, {
          tenantId: doc.tenant_id,
          matterId,
          actorUserId: portalUser.sub,
          actorMode: 'PORTAL',
          action: 'PORTAL_DOCUMENT_DOWNLOADED',
          entityType: 'document_version',
          entityId: ver.id,
          evidenceSha256: ver.sha256_hex,
          payload: {
            portalEmail: portalUser.email,
            documentId,
            versionNo: ver.version_no,
          },
        });

        return {
          disclaimer: LEGALOS_NON_RELIANCE_DISCLAIMER,
          documentId: doc.id,
          versionId: ver.id,
          versionNo: ver.version_no,
          fileName: ver.file_name,
          mimeType: ver.mime_type,
          sha256: ver.sha256_hex,
          chainOfCustodyVerified: true,
          contentBase64: bytes.toString('base64'),
        };
      },
    );
  }

  async submitQuarantinedIntakeDrop(
    portalUser: PortalClaims,
    matterId: string,
    rawBody: unknown,
  ) {
    const parsed = SubmitPortalIntakeDropSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    this.rateLimiter.assertWithinLimit({
      key: `portal-intake:${portalUser.sub}`,
      maxRequests: 20,
      windowMs: 10 * 60_000,
    });
    const bytes = Buffer.from(input.contentBase64, 'base64');

    try {
      validateSafeDocumentPayload({
        fileName: input.fileName,
        mimeType: input.mimeType,
        bytes,
      });
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Unsafe file blocked.',
      );
    }

    return withPortalContext(
      this.db.pool,
      { userId: portalUser.sub },
      async (client) => {
        const partyRes = await client.query<{
          tenant_id: string;
          party_role: string;
          can_submit_quarantined_intake: boolean;
        }>(
          `SELECT tenant_id, party_role, can_submit_quarantined_intake
           FROM matter_parties
           WHERE matter_id = $1 AND user_id = $2 AND portal_access_enabled = true`,
          [matterId, portalUser.sub],
        );
        const permittedParty = partyRes.rows.find(
          (p) => p.can_submit_quarantined_intake,
        );
        if (!permittedParty) {
          throw new ForbiddenException(
            'PORTAL_READ_ONLY: Your party role does not have quarantined evidence drop permission on this Matter.',
          );
        }

        if (input.linkedPaymentStageId) {
          const stageCheck = await client.query(
            'SELECT 1 FROM payment_stages WHERE id = $1 AND matter_id = $2',
            [input.linkedPaymentStageId, matterId],
          );
          if (stageCheck.rows.length === 0) {
            throw new BadRequestException(
              'INVALID_PAYMENT_STAGE: Linked payment stage is not visible or does not belong to this Matter.',
            );
          }
        }

        const intakeId = randomUUID();
        const stored = await this.infra.vault.writeQuarantinedIntake({
          tenantId: permittedParty.tenant_id,
          matterId,
          intakeId,
          bytes,
        });

        await client.query(
          `INSERT INTO portal_intake_drops (
            id, tenant_id, matter_id, submitted_by_user_id, party_role,
            title, file_name, mime_type, byte_size, sha256_hex,
            quarantine_storage_key, purpose, linked_payment_stage_id, notes
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            intakeId,
            permittedParty.tenant_id,
            matterId,
            portalUser.sub,
            permittedParty.party_role,
            input.title,
            input.fileName,
            input.mimeType,
            stored.byteSize,
            stored.sha256,
            stored.quarantineStorageKey,
            input.purpose,
            input.linkedPaymentStageId ?? null,
            input.notes ?? null,
          ],
        );

        await this.audit.appendEvent(client, {
          tenantId: permittedParty.tenant_id,
          matterId,
          actorUserId: portalUser.sub,
          actorMode: 'PORTAL',
          action: 'PORTAL_QUARANTINED_INTAKE_SUBMITTED',
          entityType: 'portal_intake_drop',
          entityId: intakeId,
          evidenceSha256: stored.sha256,
          payload: {
            partyRole: permittedParty.party_role,
            purpose: input.purpose,
            fileName: input.fileName,
          },
        });

        return {
          intakeId,
          status: 'QUARANTINED_PENDING_REVIEW' as const,
          sha256: stored.sha256,
        };
      },
    );
  }
}

@PortalOnly()
@Controller('api/v1/portal')
export class PortalController {
  constructor(private readonly portal: PortalService) {}

  @Get('matters')
  listMatters(@CurrentPortalUser() user: PortalClaims) {
    return this.portal.listAuthorizedMatters(user);
  }

  @Get('matters/:matterId')
  getMatter(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
  ) {
    return this.portal.getPortalMatterView(user, matterId);
  }

  @Get('matters/:matterId/documents/:documentId/download')
  downloadDocument(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Param('documentId', ParseUUIDPipe) documentId: string,
  ) {
    return this.portal.downloadSharedDocument(user, matterId, documentId);
  }

  @Post('matters/:matterId/intake-drops')
  submitIntakeDrop(
    @CurrentPortalUser() user: PortalClaims,
    @Param('matterId', ParseUUIDPipe) matterId: string,
    @Body() body: unknown,
  ) {
    return this.portal.submitQuarantinedIntakeDrop(user, matterId, body);
  }
}

@Module({
  controllers: [PortalController],
  providers: [PortalService],
})
export class PortalModule {}
