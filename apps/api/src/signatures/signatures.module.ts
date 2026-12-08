import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import type { z } from 'zod';
import {
  CancelSignatureSchema,
  CertificateSignatureRequestSchema,
  CreateSignatureRequestSchema,
  DeclineSignatureSchema,
  SIGNATURE_CONSENT_TEXT,
  SignDocumentSchema,
  type SignerInput,
} from '@legalos/contracts';
import { withPortalContext, withSystemContext, withWorkspaceContext } from '@legalos/db';
import { AuthModule, AuthService } from '../auth/auth.module.js';
import {
  AuditLedgerService,
  CurrentPortalUser,
  CurrentWorkspaceUser,
  DbService,
  InfrastructureService,
  PortalOnly,
  RequirePermissions,
  type PortalClaims,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { SignedPdfError, assertSignablePdf, buildSignedPdf, textToPdf, type SignedPdfSigner } from './signed-pdf.js';

/**
 * Electronic signatures. A lawyer sends one exact PDF version from the Matter
 * Vault to named signers (firm staff, or clients through the portal). Each
 * signer reviews it, types their name, may draw a signature, and agrees to sign
 * electronically; staff also confirm with their authenticator. When the last
 * person signs, LegalOS adds a signing certificate and stores the signed PDF
 * as the next version of the same document. The database enforces that only
 * the signer can sign, that nothing changes once closed, and that only LegalOS
 * completes a request.
 */

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequestException(r.error.flatten());
  return r.data;
}

function translate(err: unknown): never {
  const msg = err instanceof Error ? err.message : '';
  const m = /SIGNATURE_CLOSED: ([^\n]+)/.exec(msg);
  if (m) throw new ConflictException(m[1]);
  throw err;
}

interface RequestRow {
  id: string;
  tenant_id: string;
  matter_id: string;
  document_id: string;
  source_version_id: string;
  source_sha256: string;
  title: string;
  message: string | null;
  sequential: boolean;
  certificate_id: string | null;
  status: 'PENDING' | 'COMPLETED' | 'DECLINED' | 'CANCELLED';
  signed_version_id: string | null;
  signed_sha256: string | null;
  completed_at: Date | null;
  closed_reason: string | null;
  closed_at: Date | null;
  created_by_user_id: string;
  created_at: Date;
}

interface SignerRow {
  id: string;
  request_id: string;
  position: number;
  signer_kind: 'STAFF' | 'CLIENT';
  signer_user_id: string;
  display_name: string;
  email: string;
  status: 'PENDING' | 'SIGNED' | 'DECLINED';
  typed_name: string | null;
  has_drawing: boolean;
  auth_method: 'PORTAL_SIGN_IN' | 'STAFF_AUTHENTICATOR' | null;
  acted_at: Date | null;
  decline_reason: string | null;
}

const REQUEST_SQL = `SELECT id, tenant_id, matter_id, document_id, source_version_id, source_sha256, title, message, sequential,
                            certificate_id, status, signed_version_id, signed_sha256, completed_at, closed_reason, closed_at,
                            created_by_user_id, created_at
                       FROM signature_requests`;
const SIGNER_SQL = `SELECT id, request_id, position, signer_kind, signer_user_id, display_name, email, status, typed_name,
                           signature_png IS NOT NULL AS has_drawing, auth_method, acted_at, decline_reason
                      FROM signature_signers`;

const signerView = (s: SignerRow) => ({
  id: s.id,
  position: s.position,
  kind: s.signer_kind,
  userId: s.signer_user_id,
  name: s.display_name,
  email: s.email,
  status: s.status,
  typedName: s.typed_name,
  drewSignature: s.has_drawing,
  method: s.auth_method,
  actedAt: s.acted_at,
  declineReason: s.decline_reason,
});

const requestView = (r: RequestRow, signers: SignerRow[], extra: Record<string, unknown> = {}) => ({
  id: r.id,
  matterId: r.matter_id,
  documentId: r.document_id,
  sourceVersionId: r.source_version_id,
  sourceSha256: r.source_sha256,
  title: r.title,
  message: r.message,
  sequential: r.sequential,
  certificateId: r.certificate_id,
  status: r.status,
  signedVersionId: r.signed_version_id,
  signedSha256: r.signed_sha256,
  completedAt: r.completed_at,
  closedReason: r.closed_reason,
  closedAt: r.closed_at,
  createdAt: r.created_at,
  signers: signers.filter((s) => s.request_id === r.id).sort((a, b) => a.position - b.position).map(signerView),
  ...extra,
});

/** Whose turn it is: everyone pending, or (in order) only the first pending signer. */
function canSignNow(r: RequestRow, signers: SignerRow[], me: SignerRow) {
  if (r.status !== 'PENDING' || me.status !== 'PENDING') return false;
  if (!r.sequential) return true;
  return signers.filter((s) => s.request_id === r.id && s.position < me.position).every((s) => s.status === 'SIGNED');
}

interface Evidence {
  ip: string | null;
  userAgent: string | null;
}
const evidenceOf = (req: Request): Evidence => ({
  ip: (req.ip ?? '').slice(0, 64) || null,
  userAgent: (req.headers['user-agent'] ?? '').toString().slice(0, 300) || null,
});

@Injectable()
export class SignaturesService {
  private readonly log = new Logger('Signatures');

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
    private readonly infra: InfrastructureService,
    private readonly auth: AuthService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  private async signersFor(client: PoolClient, requestIds: string[]) {
    if (requestIds.length === 0) return [];
    return (await client.query<SignerRow>(`${SIGNER_SQL} WHERE request_id = ANY($1::uuid[])`, [requestIds])).rows;
  }

  /** Staff who may sign on this matter: active, not walled off, and on the team if it is restricted. */
  private async eligibleStaff(client: PoolClient, tenantId: string, matterId: string) {
    const r = await client.query<{ id: string; full_name: string; email: string }>(
      `SELECT u.id, u.full_name, u.email
         FROM tenant_members tm
         JOIN users u ON u.id = tm.user_id
         JOIN matters m ON m.id = $2
        WHERE tm.tenant_id = $1 AND tm.is_active = true
          AND NOT EXISTS (SELECT 1 FROM matter_ethical_walls w WHERE w.matter_id = m.id AND w.excluded_user_id = u.id)
          AND (m.is_restricted = false OR tm.staff_role = 'MANAGING_PARTNER' OR m.created_by_user_id = u.id
               OR EXISTS (SELECT 1 FROM matter_team_members t WHERE t.matter_id = m.id AND t.user_id = u.id))
        ORDER BY u.full_name`,
      [tenantId, matterId],
    );
    return r.rows;
  }

  /** Clients on the matter with portal access. */
  private async eligibleClients(client: PoolClient, matterId: string) {
    const r = await client.query<{ id: string; user_id: string; full_name: string; email: string; party_role: string }>(
      `SELECT mp.id, mp.user_id, u.full_name, u.email, mp.party_role
         FROM matter_parties mp JOIN users u ON u.id = mp.user_id
        WHERE mp.matter_id = $1 AND mp.portal_access_enabled = true
        ORDER BY u.full_name`,
      [matterId],
    );
    return r.rows;
  }

  async list(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await client.query('SELECT 1 FROM matters WHERE id = $1', [matterId]);
      if (!m.rows[0]) throw new NotFoundException('Matter not found or access denied.');
      const reqs = await client.query<RequestRow>(`${REQUEST_SQL} WHERE matter_id = $1 ORDER BY created_at DESC`, [matterId]);
      const signers = await this.signersFor(client, reqs.rows.map((r) => r.id));
      const pdfs = await client.query<{ id: string; document_id: string; title: string; file_name: string; version_no: number; visibility_scope: string; visible_to_party_roles: string[] }>(
        `SELECT v.id, v.document_id, d.title, v.file_name, v.version_no, d.visibility_scope, d.visible_to_party_roles
           FROM document_versions v JOIN documents d ON d.id = v.document_id
          WHERE v.matter_id = $1 AND v.version_no = d.current_version_no AND v.mime_type = 'application/pdf'
          ORDER BY d.title`,
        [matterId],
      );
      const staff = await this.eligibleStaff(client, actor.tenantId, matterId);
      const clients = await this.eligibleClients(client, matterId);
      return {
        requests: reqs.rows.map((r) => {
          const mine = signers.find((s) => s.request_id === r.id && s.signer_user_id === actor.sub);
          return requestView(r, signers, { mySignerId: mine?.id ?? null, myTurn: mine ? canSignNow(r, signers, mine) : false });
        }),
        documents: pdfs.rows.map((d) => ({
          versionId: d.id,
          documentId: d.document_id,
          title: d.title,
          fileName: d.file_name,
          versionNo: d.version_no,
          sharedWith: d.visibility_scope === 'ALL_PORTAL_PARTIES' ? 'ALL' : d.visibility_scope === 'SELECTED_PARTY_ROLES' ? d.visible_to_party_roles : [],
        })),
        staff: staff.map((s) => ({ userId: s.id, name: s.full_name, email: s.email })),
        clients: clients.map((c) => ({ partyId: c.id, name: c.full_name, email: c.email, partyRole: c.party_role })),
        consentText: SIGNATURE_CONSENT_TEXT,
      };
    });
  }

  /** Firm-wide: what is waiting for me, and every open request I can see. */
  async overview(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const reqs = await client.query<RequestRow & { reference_code: string; matter_title: string }>(
        `SELECT r.*, m.reference_code, m.title AS matter_title
           FROM (${REQUEST_SQL}) r JOIN matters m ON m.id = r.matter_id
          WHERE r.status = 'PENDING' OR r.created_at > now() - interval '90 days'
          ORDER BY r.created_at DESC LIMIT 300`,
      );
      const signers = await this.signersFor(client, reqs.rows.map((r) => r.id));
      return {
        requests: reqs.rows.map((r) => {
          const mine = signers.find((s) => s.request_id === r.id && s.signer_user_id === actor.sub);
          return requestView(r, signers, {
            matterReference: r.reference_code,
            matterTitle: r.matter_title,
            mySignerId: mine?.id ?? null,
            myTurn: mine ? canSignNow(r, signers, mine) : false,
          });
        }),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Creating
  // -------------------------------------------------------------------------

  private async resolveSigners(client: PoolClient, actor: WorkspaceClaims, matterId: string, input: SignerInput[], visible: (role: string) => boolean) {
    const staff = await this.eligibleStaff(client, actor.tenantId, matterId);
    const clients = await this.eligibleClients(client, matterId);
    const out: Array<{ kind: 'STAFF' | 'CLIENT'; userId: string; name: string; email: string }> = [];
    for (const s of input) {
      if (s.kind === 'STAFF') {
        const st = staff.find((x) => x.id === s.userId);
        if (!st) throw new BadRequestException('A staff signer must be an active member of the firm who can open this matter.');
        out.push({ kind: 'STAFF', userId: st.id, name: st.full_name, email: st.email });
      } else {
        const c = clients.find((x) => x.id === s.partyId);
        if (!c) throw new BadRequestException('A client signer must be a party on this matter with portal access.');
        if (!visible(c.party_role)) {
          throw new BadRequestException(`Share the document with ${c.full_name} in their portal first, so they can read what they are signing.`);
        }
        out.push({ kind: 'CLIENT', userId: c.user_id, name: c.full_name, email: c.email });
      }
    }
    if (new Set(out.map((o) => o.userId)).size !== out.length) throw new BadRequestException('Each signer can be added only once.');
    return out;
  }

  private async insertRequest(
    client: PoolClient,
    actor: WorkspaceClaims,
    p: {
      matterId: string;
      documentId: string;
      versionId: string;
      sha: string;
      title: string;
      message: string | null;
      sequential: boolean;
      certificateId: string | null;
      signers: Array<{ kind: 'STAFF' | 'CLIENT'; userId: string; name: string; email: string }>;
    },
  ) {
    const open = await client.query(`SELECT 1 FROM signature_requests WHERE document_id = $1 AND status = 'PENDING'`, [p.documentId]);
    if (open.rows[0]) throw new ConflictException('This document already has a signature request waiting. Finish or cancel it first.');
    const id = randomUUID();
    await client.query(
      `INSERT INTO signature_requests (id, tenant_id, matter_id, document_id, source_version_id, source_sha256, title, message,
                                       sequential, certificate_id, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, actor.tenantId, p.matterId, p.documentId, p.versionId, p.sha, p.title, p.message, p.sequential, p.certificateId, actor.sub],
    );
    let pos = 1;
    for (const s of p.signers) {
      await client.query(
        `INSERT INTO signature_signers (tenant_id, matter_id, request_id, position, signer_kind, signer_user_id, display_name, email)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [actor.tenantId, p.matterId, id, pos++, s.kind, s.userId, s.name, s.email],
      );
    }
    await this.audit.appendEvent(client, {
      tenantId: actor.tenantId,
      matterId: p.matterId,
      actorUserId: actor.sub,
      actorMode: 'WORKSPACE',
      action: 'SIGNATURE_REQUESTED',
      entityType: 'signature_request',
      entityId: id,
      evidenceSha256: p.sha,
      payload: {
        documentVersionId: p.versionId,
        signers: p.signers.map((s) => ({ kind: s.kind, userId: s.userId })),
        sequential: p.sequential,
        certificateId: p.certificateId,
      },
    });
    return id;
  }

  async create(actor: WorkspaceClaims, matterId: string, body: unknown) {
    const input = parse(CreateSignatureRequestSchema, body);
    const id = await withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const v = await client.query<{
        id: string;
        document_id: string;
        title: string;
        mime_type: string;
        byte_size: number;
        sha256_hex: string;
        worm_storage_key: string;
        version_no: number;
        current_version_no: number;
        visibility_scope: string;
        visible_to_party_roles: string[];
      }>(
        `SELECT v.id, v.document_id, d.title, v.mime_type, v.byte_size, v.sha256_hex, v.worm_storage_key, v.version_no,
                d.current_version_no, d.visibility_scope, d.visible_to_party_roles
           FROM document_versions v JOIN documents d ON d.id = v.document_id
          WHERE v.id = $1 AND v.matter_id = $2`,
        [input.documentVersionId, matterId],
      );
      const ver = v.rows[0];
      if (!ver) throw new NotFoundException('Document not found in this Matter Vault.');
      if (ver.mime_type !== 'application/pdf') throw new BadRequestException('Only PDFs can be signed. Save the document as a PDF and upload it.');
      if (ver.version_no !== ver.current_version_no) throw new BadRequestException('Send the latest version of the document for signature.');
      if (ver.byte_size > MAX_SOURCE_BYTES) throw new BadRequestException('The PDF is too large to sign (25 MB at most).');
      const bytes = await this.infra.vault.readVerifiedOriginal({ wormStorageKey: ver.worm_storage_key, expectedSha256: ver.sha256_hex });
      try {
        await assertSignablePdf(bytes);
      } catch (err) {
        if (err instanceof SignedPdfError) throw new BadRequestException(err.message);
        throw err;
      }
      const visible = (role: string) =>
        ver.visibility_scope === 'ALL_PORTAL_PARTIES' || (ver.visibility_scope === 'SELECTED_PARTY_ROLES' && ver.visible_to_party_roles.includes(role));
      const signers = await this.resolveSigners(client, actor, matterId, input.signers, visible);
      return this.insertRequest(client, actor, {
        matterId,
        documentId: ver.document_id,
        versionId: ver.id,
        sha: ver.sha256_hex,
        title: input.title ?? ver.title,
        message: input.message ?? null,
        sequential: input.sequential,
        certificateId: null,
        signers,
      });
    }).catch(translate);
    return { id, status: 'PENDING' as const };
  }

  /**
   * Turns a final s.84 certificate into a PDF in the Matter Vault and sends it
   * for signature. Client signers get to see it in their portal. When signed,
   * it becomes the certificate's signed copy.
   */
  async createForCertificate(actor: WorkspaceClaims, matterId: string, certificateId: string, body: unknown) {
    const input = parse(CertificateSignatureRequestSchema, body);
    const id = await withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const c = await client.query<{ status: string; final_text: string | null; signed_copy_version_id: string | null; signatory: string }>(
        `SELECT status, final_text, signed_copy_version_id, inputs->>'signatoryName' AS signatory
           FROM evidence_certificates WHERE id = $1 AND matter_id = $2 FOR UPDATE`,
        [certificateId, matterId],
      );
      const cert = c.rows[0];
      if (!cert) throw new NotFoundException('Certificate not found.');
      if (cert.status !== 'FINAL' || !cert.final_text) throw new BadRequestException('Finalise the certificate before sending it for signature.');
      if (cert.signed_copy_version_id) throw new ConflictException('This certificate already has a signed copy.');
      const pending = await client.query(`SELECT 1 FROM signature_requests WHERE certificate_id = $1 AND status = 'PENDING'`, [certificateId]);
      if (pending.rows[0]) throw new ConflictException('This certificate is already waiting for signature.');

      // Client signers need to read it, so share it with their roles.
      const clients = await this.eligibleClients(client, matterId);
      const roles = [
        ...new Set(
          input.signers
            .filter((s): s is Extract<SignerInput, { kind: 'CLIENT' }> => s.kind === 'CLIENT')
            .map((s) => clients.find((c) => c.id === s.partyId)?.party_role)
            .filter((r): r is string => !!r),
        ),
      ];
      const signers = await this.resolveSigners(client, actor, matterId, input.signers, () => true);

      const title = `s.84 certificate (${cert.signatory})`.slice(0, 200);
      const bytes = await textToPdf(title, cert.final_text);
      const versionId = randomUUID();
      const stored = await this.infra.vault.writeImmutableOriginal({ tenantId: actor.tenantId, matterId, versionId, bytes });
      const doc = await client.query<{ id: string }>(
        `INSERT INTO documents (tenant_id, matter_id, title, category, current_version_no, visibility_scope, visible_to_party_roles, created_by_user_id)
         VALUES ($1,$2,$3,'COURT_PROCESS',1,$4,$5::text[],$6) RETURNING id`,
        [actor.tenantId, matterId, title, roles.length ? 'SELECTED_PARTY_ROLES' : 'INTERNAL_ONLY', roles, actor.sub],
      );
      await client.query(
        `INSERT INTO document_versions (id, tenant_id, matter_id, document_id, version_no, file_name, mime_type, byte_size, sha256_hex,
                                        worm_storage_key, parent_version_id, uploaded_by_user_id)
         VALUES ($1,$2,$3,$4,1,'s84-certificate.pdf','application/pdf',$5,$6,$7,NULL,$8)`,
        [versionId, actor.tenantId, matterId, doc.rows[0]!.id, stored.byteSize, stored.sha256, stored.wormStorageKey, actor.sub],
      );
      return this.insertRequest(client, actor, {
        matterId,
        documentId: doc.rows[0]!.id,
        versionId,
        sha: stored.sha256,
        title,
        message: input.message ?? null,
        sequential: false,
        certificateId,
        signers,
      });
    }).catch(translate);
    return { id, status: 'PENDING' as const };
  }

  // -------------------------------------------------------------------------
  // Signing (shared by staff and portal)
  // -------------------------------------------------------------------------

  private async signInContext(
    client: PoolClient,
    who: { userId: string; mode: 'WORKSPACE' | 'PORTAL'; email: string },
    requestId: string,
    body: unknown,
    ev: Evidence,
    verifyStaff: (() => Promise<void>) | null,
  ) {
    const input = parse(SignDocumentSchema, body);
    const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1`, [requestId])).rows[0];
    if (!r) throw new NotFoundException('Signature request not found.');
    const all = (await client.query<SignerRow>(`${SIGNER_SQL} WHERE request_id = $1`, [requestId])).rows;
    const me = all.find((s) => s.signer_user_id === who.userId);
    if (!me) throw new ForbiddenException('You are not a signer on this request.');
    if (r.status !== 'PENDING') throw new ConflictException('This request is no longer open for signature.');
    if (me.status !== 'PENDING') throw new ConflictException('You have already responded to this request.');
    if (!canSignNow(r, all, me)) throw new ConflictException('Someone before you in the signing order has not signed yet.');
    if (input.documentSha256 !== r.source_sha256) {
      throw new ConflictException('The document you reviewed is not the one waiting for signature. Reload and review it again.');
    }
    if (me.signer_kind === 'STAFF') {
      if (!input.totpCode) throw new BadRequestException('Enter the code from your authenticator app to sign.');
      if (verifyStaff) await verifyStaff();
    }
    // Lock our row; the trigger rechecks that only we can sign it.
    await client.query('SELECT id FROM signature_signers WHERE id = $1 FOR UPDATE', [me.id]);
    await client.query(
      `UPDATE signature_signers
          SET status = 'SIGNED', typed_name = $2, signature_png = $3, signed_sha256 = $4, auth_method = $5,
              consent_text = $6, ip_address = $7, user_agent = $8, acted_at = now()
        WHERE id = $1`,
      [
        me.id,
        input.typedName,
        input.signaturePng ? Buffer.from(input.signaturePng, 'base64') : null,
        r.source_sha256,
        me.signer_kind === 'STAFF' ? 'STAFF_AUTHENTICATOR' : 'PORTAL_SIGN_IN',
        SIGNATURE_CONSENT_TEXT,
        ev.ip,
        ev.userAgent,
      ],
    );
    await this.audit.appendEvent(client, {
      tenantId: r.tenant_id,
      matterId: r.matter_id,
      actorUserId: who.userId,
      actorMode: who.mode,
      action: 'SIGNATURE_SIGNED',
      entityType: 'signature_request',
      entityId: r.id,
      evidenceSha256: r.source_sha256,
      payload: { signerId: me.id, position: me.position, typedName: input.typedName, drew: !!input.signaturePng, ip: ev.ip },
    });
    const remaining = all.filter((s) => s.id !== me.id && s.status !== 'SIGNED').length;
    return { tenantId: r.tenant_id, requestId: r.id, allSigned: remaining === 0 };
  }

  private async declineInContext(client: PoolClient, who: { userId: string; mode: 'WORKSPACE' | 'PORTAL' }, requestId: string, body: unknown) {
    const { reason } = parse(DeclineSignatureSchema, body);
    const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1`, [requestId])).rows[0];
    if (!r) throw new NotFoundException('Signature request not found.');
    const me = (await client.query<SignerRow>(`${SIGNER_SQL} WHERE request_id = $1 AND signer_user_id = $2`, [requestId, who.userId])).rows[0];
    if (!me) throw new ForbiddenException('You are not a signer on this request.');
    if (r.status !== 'PENDING' || me.status !== 'PENDING') throw new ConflictException('This request is no longer open.');
    await client.query(`UPDATE signature_signers SET status = 'DECLINED', decline_reason = $2, acted_at = now() WHERE id = $1`, [me.id, reason]);
    await client.query(
      `UPDATE signature_requests SET status = 'DECLINED', closed_reason = $2, closed_by_user_id = $3, closed_at = now() WHERE id = $1`,
      [requestId, `Declined by ${me.display_name}: ${reason}`.slice(0, 600), who.userId],
    );
    await this.audit.appendEvent(client, {
      tenantId: r.tenant_id,
      matterId: r.matter_id,
      actorUserId: who.userId,
      actorMode: who.mode,
      action: 'SIGNATURE_DECLINED',
      entityType: 'signature_request',
      entityId: r.id,
      payload: { signerId: me.id, reason },
    });
    return { id: r.id, status: 'DECLINED' as const };
  }

  async staffSign(actor: WorkspaceClaims, matterId: string, requestId: string, body: unknown, req: Request) {
    const result = await withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query('SELECT 1 FROM signature_requests WHERE id = $1 AND matter_id = $2', [requestId, matterId]);
      if (!r.rows[0]) throw new NotFoundException('Signature request not found.');
      const code = (body as { totpCode?: unknown } | null)?.totpCode;
      return this.signInContext(client, { userId: actor.sub, mode: 'WORKSPACE', email: actor.email ?? '' }, requestId, body, evidenceOf(req), async () => {
        const u = await this.db.pool.query<{ totp_secret_encrypted: string | null; totp_enabled: boolean }>(
          'SELECT totp_secret_encrypted, totp_enabled FROM users WHERE id = $1',
          [actor.sub],
        );
        const enc = u.rows[0]?.totp_secret_encrypted;
        if (!enc || !u.rows[0]?.totp_enabled) throw new ForbiddenException('Turn on two-step sign-in under Security before signing.');
        await this.auth.verifyAndConsumeStepUpTotp(actor.sub, enc, String(code));
      });
    }).catch(translate);
    return this.afterSign(result);
  }

  async staffDecline(actor: WorkspaceClaims, matterId: string, requestId: string, body: unknown) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query('SELECT 1 FROM signature_requests WHERE id = $1 AND matter_id = $2', [requestId, matterId]);
      if (!r.rows[0]) throw new NotFoundException('Signature request not found.');
      return this.declineInContext(client, { userId: actor.sub, mode: 'WORKSPACE' }, requestId, body);
    }).catch(translate);
  }

  async cancel(actor: WorkspaceClaims, matterId: string, requestId: string, body: unknown) {
    const { reason } = parse(CancelSignatureSchema, body);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1 AND matter_id = $2 FOR UPDATE`, [requestId, matterId])).rows[0];
      if (!r) throw new NotFoundException('Signature request not found.');
      if (r.status !== 'PENDING') throw new ConflictException('Only a request still waiting for signatures can be cancelled.');
      await client.query(
        `UPDATE signature_requests SET status = 'CANCELLED', closed_reason = $2, closed_by_user_id = $3, closed_at = now() WHERE id = $1`,
        [requestId, reason, actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'SIGNATURE_CANCELLED',
        entityType: 'signature_request',
        entityId: requestId,
        payload: { reason },
      });
      return { id: requestId, status: 'CANCELLED' as const };
    }).catch(translate);
  }

  /** Retry completion if it failed after the last signature (e.g. storage was briefly down). */
  async retryComplete(actor: WorkspaceClaims, matterId: string, requestId: string) {
    await withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query('SELECT 1 FROM signature_requests WHERE id = $1 AND matter_id = $2', [requestId, matterId]);
      if (!r.rows[0]) throw new NotFoundException('Signature request not found.');
    });
    const out = await this.complete(actor.tenantId, requestId);
    if (!out) throw new ConflictException('Not everyone has signed yet, or the request is closed.');
    return out;
  }

  private async afterSign(r: { tenantId: string; requestId: string; allSigned: boolean }) {
    if (!r.allSigned) return { id: r.requestId, status: 'PENDING' as const, completed: false };
    try {
      const done = await this.complete(r.tenantId, r.requestId);
      return { id: r.requestId, status: done ? ('COMPLETED' as const) : ('PENDING' as const), completed: !!done, signedVersionId: done?.signedVersionId };
    } catch (err) {
      // The signature itself is saved; the firm can retry the final step.
      this.log.error(`Completing signature request ${r.requestId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { id: r.requestId, status: 'PENDING' as const, completed: false };
    }
  }

  /**
   * Builds the signed PDF and stores it as the next version of the document.
   * Runs as LegalOS (SYSTEM mode); the row lock makes it run once.
   */
  async complete(tenantId: string, requestId: string) {
    return withSystemContext(this.db.pool, tenantId, async (client) => {
      const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1 FOR UPDATE`, [requestId])).rows[0];
      if (!r || r.status !== 'PENDING') return null;
      const signers = await client.query<
        SignerRow & { signature_png: Buffer | null; ip_address: string | null }
      >(
        `SELECT s.*, s.signature_png IS NOT NULL AS has_drawing FROM signature_signers s WHERE s.request_id = $1 ORDER BY s.position`,
        [requestId],
      );
      if (signers.rows.length === 0 || signers.rows.some((s) => s.status !== 'SIGNED')) return null;
      const ver = (
        await client.query<{ file_name: string; sha256_hex: string; worm_storage_key: string }>(
          'SELECT file_name, sha256_hex, worm_storage_key FROM document_versions WHERE id = $1',
          [r.source_version_id],
        )
      ).rows[0];
      if (!ver || ver.sha256_hex !== r.source_sha256) throw new Error('Source document version missing or changed.');
      const docRow = (
        await client.query<{ current_version_no: number }>('SELECT current_version_no FROM documents WHERE id = $1 FOR UPDATE', [r.document_id])
      ).rows[0];
      if (!docRow) throw new Error('Document missing.');
      const meta = (
        await client.query<{ reference_code: string; firm: string }>(
          'SELECT m.reference_code, t.name AS firm FROM matters m JOIN tenants t ON t.id = m.tenant_id WHERE m.id = $1',
          [r.matter_id],
        )
      ).rows[0];
      const source = await this.infra.vault.readVerifiedOriginal({ wormStorageKey: ver.worm_storage_key, expectedSha256: ver.sha256_hex });
      const pdfSigners: SignedPdfSigner[] = signers.rows.map((s) => ({
        position: s.position,
        displayName: s.display_name,
        email: s.email,
        kind: s.signer_kind,
        typedName: s.typed_name ?? s.display_name,
        signaturePng: s.signature_png,
        signedAt: s.acted_at ?? new Date(),
        authMethod: s.auth_method ?? 'PORTAL_SIGN_IN',
        ipAddress: s.ip_address,
      }));
      const bytes = await buildSignedPdf(
        source,
        {
          requestId: r.id,
          title: r.title,
          firmName: meta?.firm ?? '',
          matterReference: meta?.reference_code ?? '',
          fileName: ver.file_name,
          sourceSha256: r.source_sha256,
          consentText: SIGNATURE_CONSENT_TEXT,
        },
        pdfSigners,
      );
      const versionId = randomUUID();
      const stored = await this.infra.vault.writeImmutableOriginal({ tenantId, matterId: r.matter_id, versionId, bytes });
      const nextNo = docRow.current_version_no + 1;
      const fileName = `${ver.file_name.replace(/\.pdf$/i, '').slice(0, 150)}-signed.pdf`;
      await client.query(
        `INSERT INTO document_versions (id, tenant_id, matter_id, document_id, version_no, file_name, mime_type, byte_size, sha256_hex,
                                        worm_storage_key, parent_version_id, uploaded_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,'application/pdf',$7,$8,$9,$10,$11)`,
        [versionId, tenantId, r.matter_id, r.document_id, nextNo, fileName, stored.byteSize, stored.sha256, stored.wormStorageKey, r.source_version_id, r.created_by_user_id],
      );
      await client.query('UPDATE documents SET current_version_no = $2, updated_at = now() WHERE id = $1', [r.document_id, nextNo]);
      if (r.certificate_id) {
        await client.query(
          `UPDATE evidence_certificates SET signed_copy_version_id = $2, signed_copy_added_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'FINAL' AND signed_copy_version_id IS NULL`,
          [r.certificate_id, versionId],
        );
      }
      await client.query(
        `UPDATE signature_requests SET status = 'COMPLETED', signed_version_id = $2, signed_sha256 = $3, completed_at = now() WHERE id = $1`,
        [requestId, versionId, stored.sha256],
      );
      await this.audit.appendEvent(client, {
        tenantId,
        matterId: r.matter_id,
        actorUserId: null,
        actorMode: 'SYSTEM',
        action: 'SIGNATURE_COMPLETED',
        entityType: 'signature_request',
        entityId: requestId,
        evidenceSha256: stored.sha256,
        payload: { sourceSha256: r.source_sha256, signedVersionId: versionId, signers: signers.rows.length, certificateId: r.certificate_id },
      });
      return { signedVersionId: versionId, sha256: stored.sha256 };
    });
  }

  async downloadForStaff(actor: WorkspaceClaims, matterId: string, requestId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1 AND matter_id = $2`, [requestId, matterId])).rows[0];
      if (!r) throw new NotFoundException('Signature request not found.');
      return this.readVersion(client, r);
    });
  }

  private async readVersion(client: PoolClient, r: RequestRow) {
    const id = r.status === 'COMPLETED' ? r.signed_version_id! : r.source_version_id;
    const v = (
      await client.query<{ file_name: string; sha256_hex: string; worm_storage_key: string }>(
        'SELECT file_name, sha256_hex, worm_storage_key FROM document_versions WHERE id = $1',
        [id],
      )
    ).rows[0];
    if (!v) throw new NotFoundException('Document not available.');
    const bytes = await this.infra.vault.readVerifiedOriginal({ wormStorageKey: v.worm_storage_key, expectedSha256: v.sha256_hex });
    return { fileName: v.file_name, mimeType: 'application/pdf', sha256: v.sha256_hex, signed: r.status === 'COMPLETED', contentBase64: bytes.toString('base64') };
  }

  // -------------------------------------------------------------------------
  // Portal
  // -------------------------------------------------------------------------

  async portalList(user: PortalClaims) {
    return withPortalContext(this.db.pool, { userId: user.sub }, async (client) => {
      const reqs = await client.query<RequestRow & { reference_code: string; matter_title: string; firm: string }>(
        `SELECT r.*, m.reference_code, m.title AS matter_title, t.name AS firm
           FROM (${REQUEST_SQL}) r JOIN matters m ON m.id = r.matter_id JOIN tenants t ON t.id = r.tenant_id
          ORDER BY (r.status = 'PENDING') DESC, r.created_at DESC LIMIT 200`,
      );
      const signers = await this.signersFor(client, reqs.rows.map((r) => r.id));
      return {
        requests: reqs.rows.map((r) => {
          const mine = signers.find((s) => s.request_id === r.id && s.signer_user_id === user.sub)!;
          return requestView(r, signers, {
            matterReference: r.reference_code,
            matterTitle: r.matter_title,
            firmName: r.firm,
            mySignerId: mine.id,
            myStatus: mine.status,
            myTurn: canSignNow(r, signers, mine),
          });
        }),
        consentText: SIGNATURE_CONSENT_TEXT,
      };
    });
  }

  async portalGet(user: PortalClaims, requestId: string) {
    const all = await this.portalList(user);
    const r = all.requests.find((x) => x.id === requestId);
    if (!r) throw new NotFoundException('Signature request not found.');
    return { request: r, consentText: all.consentText };
  }

  async portalDocument(user: PortalClaims, requestId: string) {
    return withPortalContext(this.db.pool, { userId: user.sub }, async (client) => {
      const r = (await client.query<RequestRow>(`${REQUEST_SQL} WHERE id = $1`, [requestId])).rows[0];
      if (!r) throw new NotFoundException('Signature request not found.');
      const out = await this.readVersion(client, r);
      await this.audit.appendEvent(client, {
        tenantId: r.tenant_id,
        matterId: r.matter_id,
        actorUserId: user.sub,
        actorMode: 'PORTAL',
        action: 'SIGNATURE_DOCUMENT_VIEWED',
        entityType: 'signature_request',
        entityId: r.id,
        evidenceSha256: out.sha256,
        payload: { signed: out.signed },
      });
      return out;
    });
  }

  async portalSign(user: PortalClaims, requestId: string, body: unknown, req: Request) {
    const result = await withPortalContext(this.db.pool, { userId: user.sub }, (client) =>
      this.signInContext(client, { userId: user.sub, mode: 'PORTAL', email: user.email }, requestId, body, evidenceOf(req), null),
    ).catch(translate);
    return this.afterSign(result);
  }

  async portalDecline(user: PortalClaims, requestId: string, body: unknown) {
    return withPortalContext(this.db.pool, { userId: user.sub }, (client) =>
      this.declineInContext(client, { userId: user.sub, mode: 'PORTAL' }, requestId, body),
    ).catch(translate);
  }
}

@Controller('api/v1')
export class SignaturesController {
  constructor(private readonly svc: SignaturesService) {}

  @Get('signatures/overview')
  @RequirePermissions('vault:read')
  overview(@CurrentWorkspaceUser() u: WorkspaceClaims) {
    return this.svc.overview(u);
  }

  @Get('matters/:matterId/signatures')
  @RequirePermissions('vault:read')
  list(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string) {
    return this.svc.list(u, m);
  }

  @Post('matters/:matterId/signatures')
  @RequirePermissions('vault:upload')
  create(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string, @Body() b: unknown) {
    return this.svc.create(u, m, b);
  }

  @Post('matters/:matterId/evidence/certificates/:id/signature-request')
  @RequirePermissions('vault:upload')
  forCertificate(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.svc.createForCertificate(u, m, id, b);
  }

  @Get('matters/:matterId/signatures/:id/download')
  @RequirePermissions('vault:read')
  download(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.svc.downloadForStaff(u, m, id);
  }

  @Post('matters/:matterId/signatures/:id/sign')
  @HttpCode(200)
  @RequirePermissions('vault:read')
  sign(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
    @Req() req: Request,
  ) {
    return this.svc.staffSign(u, m, id, b, req);
  }

  @Post('matters/:matterId/signatures/:id/decline')
  @HttpCode(200)
  @RequirePermissions('vault:read')
  decline(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.svc.staffDecline(u, m, id, b);
  }

  @Post('matters/:matterId/signatures/:id/cancel')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  cancel(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.svc.cancel(u, m, id, b);
  }

  @Post('matters/:matterId/signatures/:id/complete')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  complete(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.svc.retryComplete(u, m, id);
  }
}

@PortalOnly()
@Controller('api/v1/portal/signatures')
export class PortalSignaturesController {
  constructor(private readonly svc: SignaturesService) {}

  @Get()
  list(@CurrentPortalUser() u: PortalClaims) {
    return this.svc.portalList(u);
  }

  @Get(':id')
  get(@CurrentPortalUser() u: PortalClaims, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.svc.portalGet(u, id);
  }

  @Get(':id/document')
  document(@CurrentPortalUser() u: PortalClaims, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.svc.portalDocument(u, id);
  }

  @Post(':id/sign')
  @HttpCode(200)
  sign(@CurrentPortalUser() u: PortalClaims, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown, @Req() req: Request) {
    return this.svc.portalSign(u, id, b, req);
  }

  @Post(':id/decline')
  @HttpCode(200)
  decline(@CurrentPortalUser() u: PortalClaims, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.portalDecline(u, id, b);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [SignaturesController, PortalSignaturesController],
  providers: [SignaturesService],
})
export class SignaturesModule {}
