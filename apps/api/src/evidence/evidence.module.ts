import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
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
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AddBundleItemSchema,
  BUNDLE_MIME_TYPES,
  CertificateInputSchema,
  CreateBundleSchema,
  SignedCopySchema,
  UpdateBundleItemSchema,
  WithdrawSchema,
  exhibitLabel,
  renderCertificate,
  type CertificateInput,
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
import { lagosToday } from '../court/court.module.js';
import { BundleBuildError, buildBundlePdf, type BundlePart } from './bundle-pdf.js';

/**
 * Electronic evidence: s.84 Evidence Act certificates drafted from facts the
 * lawyer enters, locked with a fingerprint once final; and court bundles built
 * from the Matter Vault, paginated and preserved back into the vault.
 */

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const MAX_BUNDLE_SOURCE_BYTES = 80 * 1024 * 1024;

interface DocRow {
  id: string;
  document_id: string;
  title: string;
  file_name: string;
  mime_type: string;
  byte_size: number;
  sha256_hex: string;
  worm_storage_key: string;
  version_no: number;
  preserved_on: string;
}

const DOC_SQL = `SELECT v.id, v.document_id, d.title, v.file_name, v.mime_type, v.byte_size, v.sha256_hex, v.worm_storage_key,
                        v.version_no, to_char(v.created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS preserved_on
                   FROM document_versions v JOIN documents d ON d.id = v.document_id`;

const docView = (d: DocRow) => ({
  versionId: d.id,
  documentId: d.document_id,
  title: d.title,
  fileName: d.file_name,
  mimeType: d.mime_type,
  versionNo: d.version_no,
  sha256: d.sha256_hex,
  preservedOn: d.preserved_on,
});

interface CertRow {
  id: string;
  matter_id: string;
  court_case_id: string | null;
  status: 'DRAFT' | 'FINAL' | 'WITHDRAWN';
  inputs: Omit<CertificateInput, 'documentVersionIds' | 'courtCaseId'>;
  document_version_ids: string[];
  dated: string | null;
  final_text: string | null;
  final_sha256: string | null;
  finalized_at: Date | null;
  signed_copy_version_id: string | null;
  withdrawn_reason: string | null;
  created_at: Date;
}

const CERT_SQL = `SELECT id, matter_id, court_case_id, status, inputs, document_version_ids,
                         to_char(dated, 'YYYY-MM-DD') AS dated, final_text, final_sha256, finalized_at,
                         signed_copy_version_id, withdrawn_reason, created_at
                    FROM evidence_certificates`;

interface BundleRow {
  id: string;
  matter_id: string;
  court_case_id: string | null;
  title: string;
  court_name: string | null;
  suit_number: string | null;
  parties: string | null;
  filed_by: string | null;
  exhibit_prefix: string;
  status: 'DRAFT' | 'FINAL';
  output_version_id: string | null;
  output_sha256: string | null;
  total_pages: number | null;
  manifest_sha256: string | null;
  finalized_at: Date | null;
  created_at: Date;
}

const BUNDLE_SQL = `SELECT id, matter_id, court_case_id, title, court_name, suit_number, parties, filed_by, exhibit_prefix, status,
                           output_version_id, output_sha256, total_pages, manifest_sha256, finalized_at, created_at
                      FROM court_bundles`;

const bundleView = (b: BundleRow) => ({
  id: b.id,
  matterId: b.matter_id,
  courtCaseId: b.court_case_id,
  title: b.title,
  courtName: b.court_name,
  suitNumber: b.suit_number,
  parties: b.parties,
  filedBy: b.filed_by,
  exhibitPrefix: b.exhibit_prefix,
  status: b.status,
  outputVersionId: b.output_version_id,
  outputSha256: b.output_sha256,
  totalPages: b.total_pages,
  manifestSha256: b.manifest_sha256,
  finalizedAt: b.finalized_at,
  createdAt: b.created_at,
});

@Injectable()
export class EvidenceService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
    private readonly infra: InfrastructureService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  private async matter(client: PoolClient, matterId: string) {
    const r = await client.query<{ id: string; title: string }>('SELECT id, title FROM matters WHERE id = $1', [matterId]);
    if (!r.rows[0]) throw new NotFoundException('Matter not found or access denied.');
    return r.rows[0];
  }

  private async docs(client: PoolClient, matterId: string, ids: string[]): Promise<DocRow[]> {
    const unique = [...new Set(ids)];
    const r = await client.query<DocRow>(`${DOC_SQL} WHERE v.matter_id = $1 AND v.id = ANY($2::uuid[])`, [matterId, unique]);
    if (r.rows.length !== unique.length) throw new BadRequestException('Every document must be in this Matter Vault.');
    // Keep the order the lawyer chose.
    return unique.map((id) => r.rows.find((d) => d.id === id)!);
  }

  private async courtCase(client: PoolClient, matterId: string, id: string | null | undefined) {
    if (!id) return null;
    const r = await client.query<{ id: string; court_name: string; suit_number: string; our_side: string; other_side: string | null }>(
      'SELECT id, court_name, suit_number, our_side, other_side FROM court_cases WHERE id = $1 AND matter_id = $2',
      [id, matterId],
    );
    if (!r.rows[0]) throw new BadRequestException('courtCaseId: not a case on this matter.');
    return r.rows[0];
  }

  private async certificateText(client: PoolClient, row: CertRow, dated: string) {
    const docs = await this.docs(client, row.matter_id, row.document_version_ids);
    const cc = await this.courtCase(client, row.matter_id, row.court_case_id);
    return renderCertificate(
      { ...row.inputs, documentVersionIds: row.document_version_ids, dated } as CertificateInput & { dated: string },
      docs.map((d) => ({ title: d.title, fileName: d.file_name, sha256: d.sha256_hex, preservedOn: d.preserved_on })),
      cc ? { court: cc.court_name, suitNumber: cc.suit_number } : null,
    );
  }

  private async certView(client: PoolClient, row: CertRow) {
    const docs = await this.docs(client, row.matter_id, row.document_version_ids);
    return {
      id: row.id,
      matterId: row.matter_id,
      courtCaseId: row.court_case_id,
      status: row.status,
      inputs: row.inputs,
      documents: docs.map(docView),
      dated: row.dated,
      text: row.final_text ?? (await this.certificateText(client, row, lagosToday())),
      sha256: row.final_sha256,
      finalizedAt: row.finalized_at,
      signedCopyVersionId: row.signed_copy_version_id,
      withdrawnReason: row.withdrawn_reason,
      createdAt: row.created_at,
    };
  }

  private async lockCertificate(client: PoolClient, matterId: string, id: string) {
    const r = await client.query<CertRow>(`${CERT_SQL} WHERE id = $1 AND matter_id = $2 FOR UPDATE`, [id, matterId]);
    if (!r.rows[0]) throw new NotFoundException('Certificate not found.');
    return r.rows[0];
  }

  // -------------------------------------------------------------------------
  // Overview
  // -------------------------------------------------------------------------

  /**
   * Firm-wide list of certificates and bundles. Row-level security limits it
   * to matters this person may open, so walled and restricted matters drop out.
   */
  async firmOverview(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const certs = await client.query<{
        id: string;
        matter_id: string;
        reference_code: string;
        matter_title: string;
        status: CertRow['status'];
        signatory: string | null;
        documents: number;
        dated: string | null;
        signed: boolean;
        finalized_at: Date | null;
        created_at: Date;
      }>(
        `SELECT c.id, c.matter_id, m.reference_code, m.title AS matter_title, c.status,
                c.inputs->>'signatoryName' AS signatory,
                coalesce(array_length(c.document_version_ids, 1), 0) AS documents,
                to_char(c.dated, 'YYYY-MM-DD') AS dated,
                c.signed_copy_version_id IS NOT NULL AS signed,
                c.finalized_at, c.created_at
           FROM evidence_certificates c JOIN matters m ON m.id = c.matter_id
          ORDER BY c.created_at DESC
          LIMIT 500`,
      );
      const bundles = await client.query<{
        id: string;
        matter_id: string;
        reference_code: string;
        matter_title: string;
        title: string;
        court_name: string | null;
        suit_number: string | null;
        status: BundleRow['status'];
        total_pages: number | null;
        items: number;
        finalized_at: Date | null;
        created_at: Date;
      }>(
        `SELECT b.id, b.matter_id, m.reference_code, m.title AS matter_title, b.title, b.court_name, b.suit_number,
                b.status, b.total_pages, b.finalized_at, b.created_at,
                (SELECT count(*)::int FROM court_bundle_items i WHERE i.bundle_id = b.id) AS items
           FROM court_bundles b JOIN matters m ON m.id = b.matter_id
          ORDER BY b.created_at DESC
          LIMIT 500`,
      );
      return {
        certificates: certs.rows.map((c) => ({
          id: c.id,
          matterId: c.matter_id,
          matterReference: c.reference_code,
          matterTitle: c.matter_title,
          status: c.status,
          signatoryName: c.signatory,
          documentCount: c.documents,
          dated: c.dated,
          signedCopyStored: c.signed,
          finalizedAt: c.finalized_at,
          createdAt: c.created_at,
        })),
        bundles: bundles.rows.map((b) => ({
          id: b.id,
          matterId: b.matter_id,
          matterReference: b.reference_code,
          matterTitle: b.matter_title,
          title: b.title,
          courtName: b.court_name,
          suitNumber: b.suit_number,
          status: b.status,
          totalPages: b.total_pages,
          items: b.items,
          finalizedAt: b.finalized_at,
          createdAt: b.created_at,
        })),
      };
    });
  }

  async overview(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      const certs = await client.query<CertRow>(`${CERT_SQL} WHERE matter_id = $1 ORDER BY created_at DESC`, [matterId]);
      const bundles = await client.query<BundleRow & { items: number }>(
        `SELECT b.*, (SELECT count(*)::int FROM court_bundle_items i WHERE i.bundle_id = b.id) AS items
           FROM (${BUNDLE_SQL} WHERE matter_id = $1) b ORDER BY b.created_at DESC`,
        [matterId],
      );
      const documents = await client.query<DocRow>(
        `${DOC_SQL} WHERE v.matter_id = $1 AND v.version_no = d.current_version_no ORDER BY d.title`,
        [matterId],
      );
      const cases = await client.query<{ id: string; court_name: string; suit_number: string; our_side: string; other_side: string | null }>(
        `SELECT id, court_name, suit_number, our_side, other_side FROM court_cases WHERE matter_id = $1 ORDER BY created_at`,
        [matterId],
      );
      const certificates = [];
      for (const c of certs.rows) certificates.push(await this.certView(client, c));
      return {
        certificates,
        bundles: bundles.rows.map((b) => ({ ...bundleView(b), items: b.items })),
        documents: documents.rows.map(docView),
        courtCases: cases.rows.map((c) => ({
          id: c.id,
          courtName: c.court_name,
          suitNumber: c.suit_number,
          ourSide: c.our_side,
          otherSide: c.other_side,
        })),
        bundleMimeTypes: BUNDLE_MIME_TYPES,
      };
    });
  }

  // -------------------------------------------------------------------------
  // s.84 certificates
  // -------------------------------------------------------------------------

  async createCertificate(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CertificateInputSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      await this.docs(client, matterId, input.documentVersionIds);
      await this.courtCase(client, matterId, input.courtCaseId);
      const { documentVersionIds, courtCaseId, ...inputs } = input;
      const r = await client.query<{ id: string }>(
        `INSERT INTO evidence_certificates (tenant_id, matter_id, court_case_id, inputs, document_version_ids, created_by_user_id)
         VALUES ($1,$2,$3,$4::jsonb,$5::uuid[],$6) RETURNING id`,
        [actor.tenantId, matterId, courtCaseId ?? null, JSON.stringify(inputs), [...new Set(documentVersionIds)], actor.sub],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'S84_CERTIFICATE_DRAFTED',
        entityType: 'evidence_certificate',
        entityId: r.rows[0]!.id,
        payload: { documents: documentVersionIds.length, signatory: input.signatoryName },
      });
      return { id: r.rows[0]!.id, status: 'DRAFT' as const };
    });
  }

  async updateCertificate(actor: WorkspaceClaims, matterId: string, id: string, raw: unknown) {
    const input = parseOrThrow(CertificateInputSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const row = await this.lockCertificate(client, matterId, id);
      if (row.status !== 'DRAFT') throw new ConflictException('Only a draft certificate can be changed. Withdraw it and prepare a new one.');
      await this.docs(client, matterId, input.documentVersionIds);
      await this.courtCase(client, matterId, input.courtCaseId);
      const { documentVersionIds, courtCaseId, ...inputs } = input;
      await client.query(
        `UPDATE evidence_certificates SET inputs = $1::jsonb, document_version_ids = $2::uuid[], court_case_id = $3, updated_at = now()
          WHERE id = $4`,
        [JSON.stringify(inputs), [...new Set(documentVersionIds)], courtCaseId ?? null, id],
      );
      return { id, status: 'DRAFT' as const };
    });
  }

  async getCertificate(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<CertRow>(`${CERT_SQL} WHERE id = $1 AND matter_id = $2`, [id, matterId]);
      if (!r.rows[0]) throw new NotFoundException('Certificate not found.');
      return this.certView(client, r.rows[0]);
    });
  }

  /** Locks the wording and the document fingerprints, ready to print and sign. */
  async finalizeCertificate(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const row = await this.lockCertificate(client, matterId, id);
      if (row.status !== 'DRAFT') throw new ConflictException('This certificate is already final or withdrawn.');
      const dated = lagosToday();
      const text = await this.certificateText(client, row, dated);
      const digest = sha256(text);
      await client.query(
        `UPDATE evidence_certificates SET status = 'FINAL', dated = $1::date, final_text = $2, final_sha256 = $3,
                finalized_by_user_id = $4, finalized_at = now(), updated_at = now()
          WHERE id = $5`,
        [dated, text, digest, actor.sub, id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'S84_CERTIFICATE_FINALIZED',
        entityType: 'evidence_certificate',
        entityId: id,
        evidenceSha256: digest,
        payload: { documents: row.document_version_ids, signatory: row.inputs.signatoryName },
      });
      return { id, status: 'FINAL' as const, sha256: digest };
    });
  }

  async attachSignedCopy(actor: WorkspaceClaims, matterId: string, id: string, raw: unknown) {
    const input = parseOrThrow(SignedCopySchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const row = await this.lockCertificate(client, matterId, id);
      if (row.status !== 'FINAL') throw new ConflictException('Finalise the certificate before attaching the signed copy.');
      if (row.signed_copy_version_id) throw new ConflictException('A signed copy is already attached.');
      const [doc] = await this.docs(client, matterId, [input.documentVersionId]);
      await client.query(
        `UPDATE evidence_certificates SET signed_copy_version_id = $1, signed_copy_added_at = now(), updated_at = now() WHERE id = $2`,
        [input.documentVersionId, id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'S84_CERTIFICATE_SIGNED_COPY',
        entityType: 'evidence_certificate',
        entityId: id,
        evidenceSha256: doc!.sha256_hex,
        payload: { documentVersionId: input.documentVersionId },
      });
      return { id, signedCopyVersionId: input.documentVersionId };
    });
  }

  async withdrawCertificate(actor: WorkspaceClaims, matterId: string, id: string, raw: unknown) {
    const input = parseOrThrow(WithdrawSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const row = await this.lockCertificate(client, matterId, id);
      if (row.status === 'WITHDRAWN') throw new ConflictException('Already withdrawn.');
      const used = await client.query(
        `SELECT 1 FROM court_bundle_items i JOIN court_bundles b ON b.id = i.bundle_id
          WHERE i.certificate_id = $1 AND b.status = 'DRAFT'`,
        [id],
      );
      if (used.rowCount) throw new ConflictException('A draft bundle uses this certificate. Take it off the bundle first.');
      await client.query(
        `UPDATE evidence_certificates SET status = 'WITHDRAWN', withdrawn_reason = $1, withdrawn_by_user_id = $2,
                withdrawn_at = now(), updated_at = now() WHERE id = $3`,
        [input.reason, actor.sub, id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'S84_CERTIFICATE_WITHDRAWN',
        entityType: 'evidence_certificate',
        entityId: id,
        payload: { reason: input.reason, wasFinal: row.status === 'FINAL' },
      });
      return { id, status: 'WITHDRAWN' as const };
    });
  }

  // -------------------------------------------------------------------------
  // Court bundles
  // -------------------------------------------------------------------------

  private async lockBundle(client: PoolClient, matterId: string, id: string, draftOnly = true) {
    const r = await client.query<BundleRow>(`${BUNDLE_SQL} WHERE id = $1 AND matter_id = $2 FOR UPDATE`, [id, matterId]);
    const b = r.rows[0];
    if (!b) throw new NotFoundException('Bundle not found.');
    if (draftOnly && b.status !== 'DRAFT') throw new ConflictException('This bundle is final. Start a new bundle to change it.');
    return b;
  }

  private async items(client: PoolClient, bundleId: string) {
    const r = await client.query<{
      id: string;
      position: number;
      document_version_id: string;
      description: string;
      document_date: string | null;
      certificate_id: string | null;
      page_from: number | null;
      page_to: number | null;
    }>(
      `SELECT id, position, document_version_id, description, to_char(document_date, 'YYYY-MM-DD') AS document_date,
              certificate_id, page_from, page_to
         FROM court_bundle_items WHERE bundle_id = $1 ORDER BY position`,
      [bundleId],
    );
    return r.rows;
  }

  async createBundle(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(CreateBundleSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      const cc = await this.courtCase(client, matterId, input.courtCaseId);
      const r = await client.query<{ id: string }>(
        `INSERT INTO court_bundles (tenant_id, matter_id, court_case_id, title, court_name, suit_number, parties, filed_by,
                                    exhibit_prefix, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          cc?.id ?? null,
          input.title,
          input.courtName ?? cc?.court_name ?? null,
          input.suitNumber ?? cc?.suit_number ?? null,
          input.parties ?? null,
          input.filedBy ?? null,
          input.exhibitPrefix,
          actor.sub,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_BUNDLE_STARTED',
        entityType: 'court_bundle',
        entityId: r.rows[0]!.id,
        payload: { title: input.title },
      });
      return { id: r.rows[0]!.id };
    });
  }

  async getBundle(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<BundleRow>(`${BUNDLE_SQL} WHERE id = $1 AND matter_id = $2`, [id, matterId]);
      const b = r.rows[0];
      if (!b) throw new NotFoundException('Bundle not found.');
      const items = await this.items(client, id);
      const docs = items.length ? await this.docs(client, matterId, items.map((i) => i.document_version_id)) : [];
      return {
        bundle: bundleView(b),
        items: items.map((i) => {
          const d = docs.find((x) => x.id === i.document_version_id)!;
          return {
            id: i.id,
            position: i.position,
            label: exhibitLabel(b.exhibit_prefix, i.position),
            description: i.description,
            documentDate: i.document_date,
            certificateId: i.certificate_id,
            pageFrom: i.page_from,
            pageTo: i.page_to,
            document: docView(d),
            canBundle: (BUNDLE_MIME_TYPES as readonly string[]).includes(d.mime_type),
          };
        }),
      };
    });
  }

  private async checkCertificate(client: PoolClient, matterId: string, certificateId: string, versionId: string) {
    const r = await client.query<{ status: string; document_version_ids: string[] }>(
      'SELECT status, document_version_ids FROM evidence_certificates WHERE id = $1 AND matter_id = $2',
      [certificateId, matterId],
    );
    const c = r.rows[0];
    if (!c) throw new BadRequestException('certificateId: not a certificate on this matter.');
    if (c.status !== 'FINAL') throw new BadRequestException('Only a final s.84 certificate can go in a bundle.');
    if (!c.document_version_ids.includes(versionId)) throw new BadRequestException('That certificate does not cover this document.');
  }

  async addItem(actor: WorkspaceClaims, matterId: string, bundleId: string, raw: unknown) {
    const input = parseOrThrow(AddBundleItemSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.lockBundle(client, matterId, bundleId);
      const [doc] = await this.docs(client, matterId, [input.documentVersionId]);
      if (!(BUNDLE_MIME_TYPES as readonly string[]).includes(doc!.mime_type)) {
        throw new BadRequestException(`"${doc!.title}" is a Word file. Save it as a PDF, upload that, and add the PDF.`);
      }
      if (input.certificateId) await this.checkCertificate(client, matterId, input.certificateId, input.documentVersionId);
      const dup = await client.query('SELECT 1 FROM court_bundle_items WHERE bundle_id = $1 AND document_version_id = $2', [
        bundleId,
        input.documentVersionId,
      ]);
      if (dup.rowCount) throw new ConflictException('That document is already in this bundle.');
      const next = await client.query<{ n: number }>(
        'SELECT coalesce(max(position), 0)::int + 1 AS n FROM court_bundle_items WHERE bundle_id = $1',
        [bundleId],
      );
      if (next.rows[0]!.n > 300) throw new BadRequestException('A bundle can hold up to 300 documents. Start a second volume.');
      const r = await client.query<{ id: string }>(
        `INSERT INTO court_bundle_items (tenant_id, matter_id, bundle_id, position, document_version_id, description, document_date, certificate_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8) RETURNING id`,
        [
          actor.tenantId,
          matterId,
          bundleId,
          next.rows[0]!.n,
          input.documentVersionId,
          input.description ?? doc!.title,
          input.documentDate ?? null,
          input.certificateId ?? null,
        ],
      );
      await client.query('UPDATE court_bundles SET updated_at = now() WHERE id = $1', [bundleId]);
      return { id: r.rows[0]!.id, position: next.rows[0]!.n };
    });
  }

  async updateItem(actor: WorkspaceClaims, matterId: string, bundleId: string, itemId: string, raw: unknown) {
    const input = parseOrThrow(UpdateBundleItemSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.lockBundle(client, matterId, bundleId);
      const items = await this.items(client, bundleId);
      const item = items.find((i) => i.id === itemId);
      if (!item) throw new NotFoundException('Item not found.');
      if (input.certificateId) await this.checkCertificate(client, matterId, input.certificateId, item.document_version_id);
      await client.query(
        `UPDATE court_bundle_items SET
           description = COALESCE($1, description),
           document_date = CASE WHEN $2::boolean THEN $3::date ELSE document_date END,
           certificate_id = CASE WHEN $4::boolean THEN $5::uuid ELSE certificate_id END
         WHERE id = $6`,
        [
          input.description ?? null,
          input.documentDate !== undefined,
          input.documentDate ?? null,
          input.certificateId !== undefined,
          input.certificateId ?? null,
          itemId,
        ],
      );
      if (input.move) {
        const other = items.find((i) => i.position === item.position + (input.move === 'UP' ? -1 : 1));
        if (other) {
          await client.query('UPDATE court_bundle_items SET position = $1 WHERE id = $2', [other.position, item.id]);
          await client.query('UPDATE court_bundle_items SET position = $1 WHERE id = $2', [item.position, other.id]);
        }
      }
      await client.query('UPDATE court_bundles SET updated_at = now() WHERE id = $1', [bundleId]);
      return { id: itemId };
    });
  }

  async removeItem(actor: WorkspaceClaims, matterId: string, bundleId: string, itemId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.lockBundle(client, matterId, bundleId);
      const del = await client.query('DELETE FROM court_bundle_items WHERE id = $1 AND bundle_id = $2', [itemId, bundleId]);
      if (!del.rowCount) throw new NotFoundException('Item not found.');
      // Close the gap so exhibit numbers stay continuous.
      await client.query(
        `UPDATE court_bundle_items i SET position = r.rn
           FROM (SELECT id, row_number() OVER (ORDER BY position)::int AS rn FROM court_bundle_items WHERE bundle_id = $1) r
          WHERE i.id = r.id AND i.position <> r.rn`,
        [bundleId],
      );
      await client.query('UPDATE court_bundles SET updated_at = now() WHERE id = $1', [bundleId]);
      return { removed: true };
    });
  }

  /** Reads every exhibit from the vault (verifying its hash) and builds the PDF. */
  private async build(client: PoolClient, actor: WorkspaceClaims, b: BundleRow, draft: boolean) {
    const items = await this.items(client, b.id);
    if (!items.length) throw new BadRequestException('Add at least one document to the bundle.');
    const docs = await this.docs(client, b.matter_id, items.map((i) => i.document_version_id));
    const total = docs.reduce((s, d) => s + d.byte_size, 0);
    if (total > MAX_BUNDLE_SOURCE_BYTES) {
      throw new BadRequestException('These documents are too large for one bundle. Split them into volumes.');
    }
    const certIds = [...new Set(items.map((i) => i.certificate_id).filter((x): x is string => Boolean(x)))];
    const certs = certIds.length
      ? (
          await client.query<{ id: string; status: string; final_text: string; final_sha256: string }>(
            'SELECT id, status, final_text, final_sha256 FROM evidence_certificates WHERE id = ANY($1::uuid[])',
            [certIds],
          )
        ).rows
      : [];
    const parts: BundlePart[] = [];
    for (const i of items) {
      const d = docs.find((x) => x.id === i.document_version_id)!;
      const cert = i.certificate_id ? certs.find((c) => c.id === i.certificate_id) : undefined;
      if (cert && cert.status !== 'FINAL') {
        throw new ConflictException(`The certificate for ${exhibitLabel(b.exhibit_prefix, i.position)} has been withdrawn.`);
      }
      parts.push({
        label: exhibitLabel(b.exhibit_prefix, i.position),
        description: i.description,
        documentDate: i.document_date,
        fileName: d.file_name,
        mimeType: d.mime_type,
        sha256: d.sha256_hex,
        bytes: await this.infra.vault.readVerifiedOriginal({ wormStorageKey: d.worm_storage_key, expectedSha256: d.sha256_hex }),
        certificate: cert ? { id: cert.id, text: cert.final_text, sha256: cert.final_sha256 } : null,
      });
    }
    const firm = await client.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [actor.tenantId]);
    try {
      const built = await buildBundlePdf(
        {
          title: b.title,
          courtName: b.court_name,
          suitNumber: b.suit_number,
          parties: b.parties,
          filedBy: b.filed_by,
          firmName: firm.rows[0]?.name ?? 'Law firm',
          dated: lagosToday(),
          draft,
        },
        parts,
      );
      return { built, items, parts };
    } catch (err) {
      if (err instanceof BundleBuildError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  async previewBundle(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const b = await this.lockBundle(client, matterId, id, false);
      const { built } = await this.build(client, actor, b, b.status === 'DRAFT');
      return {
        fileName: `${b.title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bundle'}${b.status === 'DRAFT' ? '-DRAFT' : ''}.pdf`,
        mimeType: 'application/pdf',
        totalPages: built.totalPages,
        contentBase64: built.bytes.toString('base64'),
      };
    });
  }

  /** Builds the bundle, preserves it in the Matter Vault and locks it. */
  async finalizeBundle(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const b = await this.lockBundle(client, matterId, id);
      const { built, items, parts } = await this.build(client, actor, b, false);
      const manifest = {
        bundleId: b.id,
        title: b.title,
        courtName: b.court_name,
        suitNumber: b.suit_number,
        totalPages: built.totalPages,
        items: items.map((i, k) => ({
          label: parts[k]!.label,
          description: i.description,
          documentVersionId: i.document_version_id,
          fileName: parts[k]!.fileName,
          sha256: parts[k]!.sha256,
          pageFrom: built.ranges[k]!.pageFrom,
          pageTo: built.ranges[k]!.pageTo,
          certificateId: i.certificate_id,
          certificateSha256: parts[k]!.certificate?.sha256 ?? null,
        })),
      };
      const manifestJson = JSON.stringify(manifest);
      const versionId = randomUUID();
      const stored = await this.infra.vault.writeImmutableOriginal({ tenantId: actor.tenantId, matterId, versionId, bytes: built.bytes });
      const docIns = await client.query<{ id: string }>(
        `INSERT INTO documents (tenant_id, matter_id, title, category, current_version_no, visibility_scope, visible_to_party_roles, created_by_user_id)
         VALUES ($1,$2,$3,'COURT_PROCESS',1,'INTERNAL_ONLY','{}'::text[],$4) RETURNING id`,
        [actor.tenantId, matterId, `Bundle: ${b.title}`.slice(0, 200), actor.sub],
      );
      const fileName = `${b.title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'bundle'}.pdf`;
      await client.query(
        `INSERT INTO document_versions (id, tenant_id, matter_id, document_id, version_no, file_name, mime_type, byte_size, sha256_hex,
                                        worm_storage_key, parent_version_id, uploaded_by_user_id)
         VALUES ($1,$2,$3,$4,1,$5,'application/pdf',$6,$7,$8,NULL,$9)`,
        [versionId, actor.tenantId, matterId, docIns.rows[0]!.id, fileName, stored.byteSize, stored.sha256, stored.wormStorageKey, actor.sub],
      );
      for (let k = 0; k < items.length; k++) {
        await client.query('UPDATE court_bundle_items SET page_from = $1, page_to = $2 WHERE id = $3', [
          built.ranges[k]!.pageFrom,
          built.ranges[k]!.pageTo,
          items[k]!.id,
        ]);
      }
      const manifestSha = sha256(manifestJson);
      await client.query(
        `UPDATE court_bundles SET status = 'FINAL', output_version_id = $1, output_sha256 = $2, total_pages = $3,
                manifest = $4::jsonb, manifest_sha256 = $5, finalized_by_user_id = $6, finalized_at = now(), updated_at = now()
          WHERE id = $7`,
        [versionId, stored.sha256, built.totalPages, manifestJson, manifestSha, actor.sub, id],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_BUNDLE_FINALIZED',
        entityType: 'court_bundle',
        entityId: id,
        evidenceSha256: stored.sha256,
        payload: { documents: items.length, totalPages: built.totalPages, manifestSha256: manifestSha, outputVersionId: versionId },
      });
      return {
        id,
        status: 'FINAL' as const,
        totalPages: built.totalPages,
        outputVersionId: versionId,
        outputDocumentId: docIns.rows[0]!.id,
        sha256: stored.sha256,
      };
    });
  }

  async downloadBundle(actor: WorkspaceClaims, matterId: string, id: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<BundleRow>(`${BUNDLE_SQL} WHERE id = $1 AND matter_id = $2`, [id, matterId]);
      const b = r.rows[0];
      if (!b) throw new NotFoundException('Bundle not found.');
      if (b.status !== 'FINAL' || !b.output_version_id) throw new ConflictException('Finalise the bundle first, or download the draft preview.');
      const v = await client.query<{ file_name: string; sha256_hex: string; worm_storage_key: string }>(
        'SELECT file_name, sha256_hex, worm_storage_key FROM document_versions WHERE id = $1',
        [b.output_version_id],
      );
      const ver = v.rows[0]!;
      const bytes = await this.infra.vault.readVerifiedOriginal({ wormStorageKey: ver.worm_storage_key, expectedSha256: ver.sha256_hex });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COURT_BUNDLE_DOWNLOADED',
        entityType: 'court_bundle',
        entityId: id,
        evidenceSha256: ver.sha256_hex,
        payload: {},
      });
      return { fileName: ver.file_name, mimeType: 'application/pdf', sha256: ver.sha256_hex, contentBase64: bytes.toString('base64') };
    });
  }
}

@Controller('api/v1/matters/:matterId/evidence')
export class EvidenceController {
  constructor(private readonly evidence: EvidenceService) {}

  @Get()
  @RequirePermissions('vault:read')
  overview(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string) {
    return this.evidence.overview(u, m);
  }

  @Post('certificates')
  @RequirePermissions('vault:upload')
  createCertificate(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string, @Body() b: unknown) {
    return this.evidence.createCertificate(u, m, b);
  }

  @Get('certificates/:id')
  @RequirePermissions('vault:read')
  getCertificate(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.getCertificate(u, m, id);
  }

  @Patch('certificates/:id')
  @RequirePermissions('vault:upload')
  updateCertificate(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.evidence.updateCertificate(u, m, id, b);
  }

  @Post('certificates/:id/finalize')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  finalizeCertificate(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.finalizeCertificate(u, m, id);
  }

  @Post('certificates/:id/signed-copy')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  signedCopy(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.evidence.attachSignedCopy(u, m, id, b);
  }

  @Post('certificates/:id/withdraw')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  withdraw(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.evidence.withdrawCertificate(u, m, id, b);
  }

  @Post('bundles')
  @RequirePermissions('vault:upload')
  createBundle(@CurrentWorkspaceUser() u: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) m: string, @Body() b: unknown) {
    return this.evidence.createBundle(u, m, b);
  }

  @Get('bundles/:id')
  @RequirePermissions('vault:read')
  getBundle(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.getBundle(u, m, id);
  }

  @Post('bundles/:id/items')
  @RequirePermissions('vault:upload')
  addItem(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() b: unknown,
  ) {
    return this.evidence.addItem(u, m, id, b);
  }

  @Patch('bundles/:id/items/:itemId')
  @RequirePermissions('vault:upload')
  updateItem(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
    @Body() b: unknown,
  ) {
    return this.evidence.updateItem(u, m, id, itemId, b);
  }

  @Delete('bundles/:id/items/:itemId')
  @RequirePermissions('vault:upload')
  removeItem(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
  ) {
    return this.evidence.removeItem(u, m, id, itemId);
  }

  @Post('bundles/:id/preview')
  @HttpCode(200)
  @RequirePermissions('vault:read')
  preview(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.previewBundle(u, m, id);
  }

  @Post('bundles/:id/finalize')
  @HttpCode(200)
  @RequirePermissions('vault:upload')
  finalize(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.finalizeBundle(u, m, id);
  }

  @Get('bundles/:id/download')
  @RequirePermissions('vault:read')
  download(
    @CurrentWorkspaceUser() u: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) m: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.evidence.downloadBundle(u, m, id);
  }
}

@Controller('api/v1/evidence')
export class EvidenceOverviewController {
  constructor(private readonly evidence: EvidenceService) {}

  @Get('overview')
  @RequirePermissions('vault:read')
  overview(@CurrentWorkspaceUser() u: WorkspaceClaims) {
    return this.evidence.firmOverview(u);
  }
}

@Module({
  controllers: [EvidenceOverviewController, EvidenceController],
  providers: [EvidenceService],
})
export class EvidenceModule {}
