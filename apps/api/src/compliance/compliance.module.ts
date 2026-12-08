import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CONFLICT_CHECK_VALID_DAYS,
  CONFLICT_SIDE_LABELS,
  CONFLICT_SOURCES,
  ComplianceSettingsSchema,
  DEFAULT_COMPLIANCE_SETTINGS,
  DecideConflictCheckSchema,
  RecordCddSchema,
  RunConflictCheckSchema,
  hasStaffPermission,
  isAdverse,
  matchName,
  type ComplianceSettings,
  type ConflictSide,
  type ConflictSource,
  type MatchStrength,
} from '@legalos/contracts';
import { withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CurrentWorkspaceUser,
  DbService,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { lagosToday } from '../court/court.module.js';

/**
 * Compliance. Conflict checks search every name the firm holds, including in
 * restricted matters; those hits are stored but their details are shown only
 * to people who can open the matter (row-level security on the hits). Client
 * due diligence is kept per client, firm-wide. Cash receipts over the legal
 * cash limit are listed for review.
 */

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

const STRENGTH_RANK: Record<MatchStrength, number> = { EXACT: 3, STRONG: 2, POSSIBLE: 1 };
const MAX_HITS = 200;

function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1 + months, 1, 12));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0, 12)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

interface Candidate {
  source: ConflictSource;
  matter_id: string | null;
  matter_reference: string | null;
  matter_title: string | null;
  matter_restricted: boolean;
  name: string;
}

interface CheckRow {
  id: string;
  matter_id: string | null;
  description: string;
  names: Array<{ name: string; side: ConflictSide }>;
  hit_count: number;
  adverse_count: number;
  restricted_summary: Array<{ hitId: string; searchedName: string; side: ConflictSide; source: ConflictSource; strength: MatchStrength; adverse: boolean }>;
  status: 'PENDING' | 'CLEAR' | 'WAIVED' | 'DECLINED';
  decision_note: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  used_for_matter_id: string | null;
  created_by: string;
  created_at: Date;
}

const CHECK_SQL = `SELECT c.id, c.matter_id, c.description, c.names, c.hit_count, c.adverse_count, c.restricted_summary, c.status,
  c.decision_note, d.full_name AS decided_by, c.decided_at, c.used_for_matter_id, u.full_name AS created_by, c.created_at
  FROM conflict_checks c JOIN users u ON u.id = c.created_by_user_id LEFT JOIN users d ON d.id = c.decided_by_user_id`;

export async function loadComplianceSettings(client: PoolClient, tenantId: string): Promise<ComplianceSettings> {
  const r = await client.query<{
    require_conflict_check: boolean;
    cash_limit_individual_minor: string;
    cash_limit_company_minor: string;
    cdd_review_months_high: number;
    cdd_review_months_standard: number;
  }>('SELECT * FROM compliance_settings WHERE tenant_id = $1', [tenantId]);
  const s = r.rows[0];
  if (!s) return { ...DEFAULT_COMPLIANCE_SETTINGS };
  return {
    requireConflictCheck: s.require_conflict_check,
    cashLimitIndividualMinor: Number(s.cash_limit_individual_minor),
    cashLimitCompanyMinor: Number(s.cash_limit_company_minor),
    cddReviewMonthsHigh: s.cdd_review_months_high,
    cddReviewMonthsStandard: s.cdd_review_months_standard,
  };
}

/**
 * Called when a matter is opened. Checks the conflict check the firm asks for
 * (or the one offered) is cleared, recent and unused, and links it.
 */
export async function claimConflictCheckForMatter(
  client: PoolClient,
  tenantId: string,
  matterId: string,
  checkId: string | undefined,
): Promise<void> {
  const settings = await loadComplianceSettings(client, tenantId);
  if (!checkId) {
    if (settings.requireConflictCheck) {
      throw new ConflictException('CONFLICT_CHECK_REQUIRED: run a conflict check and have it cleared before opening a matter.');
    }
    return;
  }
  const r = await client.query<{ status: string; used_for_matter_id: string | null; created_at: Date; matter_id: string | null }>(
    'SELECT status, used_for_matter_id, created_at, matter_id FROM conflict_checks WHERE id = $1 FOR UPDATE',
    [checkId],
  );
  const c = r.rows[0];
  if (!c) throw new BadRequestException('conflictCheckId: no such conflict check.');
  if (c.status !== 'CLEAR' && c.status !== 'WAIVED') throw new ConflictException('That conflict check has not been cleared.');
  if (c.used_for_matter_id) throw new ConflictException('That conflict check was already used to open a matter.');
  if (c.matter_id) throw new ConflictException('That conflict check was run on an existing matter.');
  if (Date.now() - c.created_at.getTime() > CONFLICT_CHECK_VALID_DAYS * 86_400_000) {
    throw new ConflictException(`That conflict check is more than ${CONFLICT_CHECK_VALID_DAYS} days old. Run it again.`);
  }
  await client.query('UPDATE conflict_checks SET used_for_matter_id = $1 WHERE id = $2', [matterId, checkId]);
}

@Injectable()
export class ComplianceService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  // -------------------------------------------------------------------------
  // Conflict checks
  // -------------------------------------------------------------------------

  async runCheck(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(RunConflictCheckSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      if (input.matterId) {
        const m = await client.query('SELECT 1 FROM matters WHERE id = $1', [input.matterId]);
        if (!m.rowCount) throw new NotFoundException('Matter not found.');
      }
      const cands = await client.query<Candidate>('SELECT * FROM legalos_conflict_candidates()');
      type Hit = { id: string; searchedName: string; side: ConflictSide; source: ConflictSource; strength: MatchStrength; adverse: boolean; c: Candidate };
      const best = new Map<string, Hit>();
      for (const n of input.names) {
        for (const c of cands.rows) {
          if (input.matterId && c.matter_id === input.matterId) continue;
          const strength = matchName(n.name, c.name);
          if (!strength) continue;
          const hit: Hit = { id: randomUUID(), searchedName: n.name, side: n.side, source: c.source, strength, adverse: isAdverse(n.side, c.source), c };
          const key = `${n.name}|${c.source}|${c.matter_id ?? c.matter_title}|${c.name.toLowerCase()}`;
          const prev = best.get(key);
          if (!prev || STRENGTH_RANK[strength] > STRENGTH_RANK[prev.strength]) best.set(key, hit);
        }
      }
      const hits = [...best.values()]
        .sort((a, b) => Number(b.adverse) - Number(a.adverse) || STRENGTH_RANK[b.strength] - STRENGTH_RANK[a.strength])
        .slice(0, MAX_HITS);
      const restricted = hits
        .filter((h) => h.c.matter_restricted && h.c.matter_id)
        .map((h) => ({ hitId: h.id, searchedName: h.searchedName, side: h.side, source: h.source, strength: h.strength, adverse: h.adverse }));
      const adverse = hits.filter((h) => h.adverse).length;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO conflict_checks (tenant_id, matter_id, description, names, hit_count, adverse_count, restricted_summary, status,
                                      decision_note, decided_by_user_id, decided_at, created_by_user_id)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9,$10,$11,$12) RETURNING id`,
        [
          actor.tenantId,
          input.matterId ?? null,
          input.description,
          JSON.stringify(input.names),
          hits.length,
          adverse,
          // Opaque hit ids only, so a viewer's own visible hits can be told apart; no matter or name.
          JSON.stringify(restricted),
          hits.length === 0 ? 'CLEAR' : 'PENDING',
          hits.length === 0 ? 'No matches anywhere in the firm.' : null,
          hits.length === 0 ? actor.sub : null,
          hits.length === 0 ? new Date() : null,
          actor.sub,
        ],
      );
      const checkId = ins.rows[0]!.id;
      for (const h of hits) {
        await client.query(
          `INSERT INTO conflict_check_hits (id, tenant_id, check_id, searched_name, side, source, strength, adverse, matched_name,
                                            matter_id, matter_reference, matter_title, matter_restricted)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            h.id,
            actor.tenantId,
            checkId,
            h.searchedName,
            h.side,
            h.source,
            h.strength,
            h.adverse,
            h.c.name,
            h.c.matter_id,
            h.c.matter_reference,
            h.c.matter_title,
            h.c.matter_restricted,
          ],
        );
      }
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId: input.matterId ?? null,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CONFLICT_CHECK_RUN',
        entityType: 'conflict_check',
        entityId: checkId,
        payload: { names: input.names, hits: hits.length, adverse },
      });
      return this.loadCheck(client, actor, checkId);
    });
  }

  private async loadCheck(client: PoolClient, actor: WorkspaceClaims, checkId: string) {
    const r = await client.query<CheckRow>(`${CHECK_SQL} WHERE c.id = $1`, [checkId]);
    const c = r.rows[0];
    if (!c) throw new NotFoundException('Conflict check not found.');
    const hits = await client.query<{
      id: string;
      searched_name: string;
      side: ConflictSide;
      source: ConflictSource;
      strength: MatchStrength;
      adverse: boolean;
      matched_name: string;
      matter_id: string | null;
      matter_reference: string | null;
      matter_title: string | null;
      matter_restricted: boolean;
    }>(
      `SELECT id, searched_name, side, source, strength, adverse, matched_name, matter_id, matter_reference, matter_title, matter_restricted
         FROM conflict_check_hits WHERE check_id = $1
        ORDER BY adverse DESC, CASE strength WHEN 'EXACT' THEN 0 WHEN 'STRONG' THEN 1 ELSE 2 END, matched_name`,
      [checkId],
    );
    // Hits in restricted matters this viewer cannot open: what kind of match, never which matter or whose name.
    const visible = new Set(hits.rows.map((h) => h.id));
    const hidden = c.restricted_summary.filter((h) => !visible.has(h.hitId));
    return {
      id: c.id,
      matterId: c.matter_id,
      description: c.description,
      names: c.names.map((n) => ({ ...n, sideLabel: CONFLICT_SIDE_LABELS[n.side] })),
      hitCount: c.hit_count,
      adverseCount: c.adverse_count,
      status: c.status,
      decisionNote: c.decision_note,
      decidedBy: c.decided_by,
      decidedAt: c.decided_at?.toISOString() ?? null,
      usedForMatterId: c.used_for_matter_id,
      createdBy: c.created_by,
      createdAt: c.created_at.toISOString(),
      expired: Date.now() - c.created_at.getTime() > CONFLICT_CHECK_VALID_DAYS * 86_400_000,
      hits: hits.rows.map((h) => ({
        searchedName: h.searched_name,
        side: h.side,
        source: h.source,
        sourceLabel: CONFLICT_SOURCES[h.source].label,
        strength: h.strength,
        adverse: h.adverse,
        matchedName: h.matched_name,
        matter: h.matter_id ? { id: h.matter_id, reference: h.matter_reference, title: h.matter_title, restricted: h.matter_restricted } : null,
        enquiry: h.source === 'DECLINED_ENQUIRY' ? h.matter_title : null,
      })),
      hiddenHits: hidden.map((h) => ({
        searchedName: h.searchedName,
        sourceLabel: CONFLICT_SOURCES[h.source].label,
        strength: h.strength,
        adverse: h.adverse,
      })),
      canDecide: c.status === 'PENDING' && hasStaffPermission(actor.staffRole, 'compliance:manage'),
    };
  }

  async getCheck(actor: WorkspaceClaims, checkId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), (client) => this.loadCheck(client, actor, checkId));
  }

  async listChecks(actor: WorkspaceClaims, matterId?: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<CheckRow & { used_ref: string | null }>(
        `SELECT c.id, c.matter_id, c.description, c.names, c.hit_count, c.adverse_count, c.restricted_summary, c.status,
                c.decision_note, d.full_name AS decided_by, c.decided_at, c.used_for_matter_id, u.full_name AS created_by, c.created_at,
                um.reference_code AS used_ref
           FROM conflict_checks c JOIN users u ON u.id = c.created_by_user_id LEFT JOIN users d ON d.id = c.decided_by_user_id
           LEFT JOIN matters um ON um.id = c.used_for_matter_id
          ${matterId ? 'WHERE c.matter_id = $1 OR c.used_for_matter_id = $1' : ''}
          ORDER BY c.created_at DESC LIMIT 200`,
        matterId ? [matterId] : [],
      );
      return {
        checks: r.rows.map((c) => ({
          id: c.id,
          description: c.description,
          names: c.names,
          hitCount: c.hit_count,
          adverseCount: c.adverse_count,
          status: c.status,
          decidedBy: c.decided_by,
          createdBy: c.created_by,
          createdAt: c.created_at.toISOString(),
          matterId: c.matter_id,
          usedForMatterId: c.used_for_matter_id,
          usedForReference: c.used_ref,
          usable:
            (c.status === 'CLEAR' || c.status === 'WAIVED') &&
            !c.used_for_matter_id &&
            !c.matter_id &&
            Date.now() - c.created_at.getTime() <= CONFLICT_CHECK_VALID_DAYS * 86_400_000,
        })),
      };
    });
  }

  async decide(actor: WorkspaceClaims, checkId: string, raw: unknown) {
    const input = parseOrThrow(DecideConflictCheckSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<{ status: string; matter_id: string | null; created_by_user_id: string; restricted_summary: unknown[] }>(
        'SELECT status, matter_id, created_by_user_id, restricted_summary FROM conflict_checks WHERE id = $1 FOR UPDATE',
        [checkId],
      );
      const c = r.rows[0];
      if (!c) throw new NotFoundException('Conflict check not found.');
      if (c.status !== 'PENDING') throw new ConflictException('This check has already been decided. Run a new one if things have changed.');
      // Someone who cannot see every hit should not be the one to clear it.
      const hidden = await this.loadCheck(client, actor, checkId);
      if (hidden.hiddenHits.length && input.decision !== 'DECLINED') {
        throw new ForbiddenException(
          'Some matches are in restricted matters you cannot open. Ask a partner on those matters, or the managing partner, to decide.',
        );
      }
      await client.query(
        `UPDATE conflict_checks SET status = $1, decision_note = $2, decided_by_user_id = $3, decided_at = now() WHERE id = $4`,
        [input.decision, input.note ?? null, actor.sub, checkId],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId: c.matter_id,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CONFLICT_CHECK_DECIDED',
        entityType: 'conflict_check',
        entityId: checkId,
        payload: { decision: input.decision, note: input.note ?? null },
      });
      return this.loadCheck(client, actor, checkId);
    });
  }

  // -------------------------------------------------------------------------
  // Client due diligence
  // -------------------------------------------------------------------------

  private async partyOnMatter(client: PoolClient, matterId: string, partyId: string) {
    const r = await client.query<{ user_id: string; full_name: string; organization_name: string | null; party_role: string }>(
      `SELECT mp.user_id, u.full_name, mp.organization_name, mp.party_role
         FROM matter_parties mp JOIN users u ON u.id = mp.user_id WHERE mp.id = $1 AND mp.matter_id = $2`,
      [partyId, matterId],
    );
    if (!r.rows[0]) throw new NotFoundException('Not a party on this matter.');
    if (!['CLIENT', 'BUYER', 'SELLER'].includes(r.rows[0].party_role)) {
      throw new BadRequestException('Due diligence is recorded for clients, buyers and sellers only.');
    }
    return r.rows[0];
  }

  private cddView(r: CddRow, today: string) {
    const awaiting = r.needs_approval && !r.approved_by;
    return {
      id: r.id,
      clientType: r.client_type,
      idType: r.id_type,
      idLast4: r.id_last4,
      idDocument: r.id_document_version_id ? { versionId: r.id_document_version_id, title: r.id_document_title ?? 'Document' } : null,
      verifiedOn: r.verified_on,
      risk: r.risk,
      pep: r.pep,
      pepNote: r.pep_note,
      sourceOfFunds: r.source_of_funds,
      beneficialOwners: r.beneficial_owners,
      notes: r.notes,
      reviewDue: r.review_due,
      recordedBy: r.recorded_by,
      approvedBy: r.approved_by,
      status: awaiting ? 'AWAITING_APPROVAL' : r.review_due < today ? 'REVIEW_DUE' : 'CURRENT',
    };
  }

  async matterCompliance(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await client.query('SELECT 1 FROM matters WHERE id = $1', [matterId]);
      if (!m.rowCount) throw new NotFoundException('Matter not found.');
      const today = lagosToday();
      const parties = await client.query<{ id: string; user_id: string; full_name: string; organization_name: string | null; party_role: string }>(
        `SELECT mp.id, mp.user_id, u.full_name, mp.organization_name, mp.party_role
           FROM matter_parties mp JOIN users u ON u.id = mp.user_id
          WHERE mp.matter_id = $1 AND mp.party_role IN ('CLIENT','BUYER','SELLER') ORDER BY mp.party_role, u.full_name`,
        [matterId],
      );
      const cdd = await client.query<CddRow>(
        `${CDD_SQL} WHERE r.client_user_id = ANY($1::uuid[]) ORDER BY r.created_at DESC`,
        [parties.rows.map((p) => p.user_id)],
      );
      const docs = await client.query<{ version_id: string; title: string }>(
        `SELECT v.id AS version_id, d.title FROM documents d
           JOIN document_versions v ON v.document_id = d.id AND v.version_no = d.current_version_no
          WHERE d.matter_id = $1 ORDER BY d.title`,
        [matterId],
      );
      const settings = await loadComplianceSettings(client, actor.tenantId);
      const cash = await client.query<{ id: string; amount_minor: string; currency: string; entry_date: string; counterparty: string; cash_note: string | null }>(
        `SELECT id, amount_minor::text, currency, to_char(entry_date,'YYYY-MM-DD') AS entry_date, counterparty, cash_note
           FROM client_money_entries WHERE matter_id = $1 AND received_as = 'CASH' AND status = 'POSTED' ORDER BY entry_date DESC`,
        [matterId],
      );
      const checks = await this.listChecks(actor, matterId);
      return {
        parties: parties.rows.map((p) => {
          const history = cdd.rows.filter((r) => r.client_user_id === p.user_id);
          const current = history[0] ? this.cddView(history[0], today) : null;
          return {
            partyId: p.id,
            name: p.organization_name ? `${p.organization_name} (${p.full_name})` : p.full_name,
            partyRole: p.party_role,
            cdd: current,
            history: history.slice(1).map((r) => this.cddView(r, today)),
          };
        }),
        cashReceipts: cash.rows.map((c) => ({
          id: c.id,
          amountMinor: Number(c.amount_minor),
          currency: c.currency,
          date: c.entry_date,
          from: c.counterparty,
          note: c.cash_note,
          overLimit: c.currency !== 'NGN' || Number(c.amount_minor) > settings.cashLimitIndividualMinor || !!c.cash_note,
        })),
        checks: checks.checks,
        documents: docs.rows.map((d) => ({ versionId: d.version_id, title: d.title })),
        canApproveHighRisk: hasStaffPermission(actor.staffRole, 'compliance:manage'),
      };
    });
  }

  async recordCdd(actor: WorkspaceClaims, matterId: string, partyId: string, raw: unknown) {
    const input = parseOrThrow(RecordCddSchema, raw);
    const today = lagosToday();
    if (input.verifiedOn > today) throw new BadRequestException('verifiedOn: cannot be in the future.');
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const p = await this.partyOnMatter(client, matterId, partyId);
      if (input.idDocumentVersionId) {
        const ok = await client.query('SELECT 1 FROM document_versions WHERE id = $1 AND matter_id = $2', [input.idDocumentVersionId, matterId]);
        if (!ok.rowCount) throw new BadRequestException('idDocumentVersionId: not a document on this matter.');
      }
      const settings = await loadComplianceSettings(client, actor.tenantId);
      const reviewDue = addMonths(input.verifiedOn, input.risk === 'HIGH' ? settings.cddReviewMonthsHigh : settings.cddReviewMonthsStandard);
      const needsApproval = input.risk === 'HIGH';
      const r = await client.query<{ id: string }>(
        `INSERT INTO cdd_records (tenant_id, client_user_id, matter_id, client_type, id_type, id_last4, id_document_version_id, verified_on,
                                  risk, pep, pep_note, source_of_funds, beneficial_owners, notes, review_due, needs_approval, recorded_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13::jsonb,$14,$15::date,$16,$17) RETURNING id`,
        [
          actor.tenantId,
          p.user_id,
          matterId,
          input.clientType,
          input.idType,
          input.idNumberLast4.toUpperCase(),
          input.idDocumentVersionId ?? null,
          input.verifiedOn,
          input.risk,
          input.pep,
          input.pep ? input.pepNote : null,
          input.sourceOfFunds ?? null,
          JSON.stringify(input.beneficialOwners),
          input.notes ?? null,
          reviewDue,
          needsApproval,
          actor.sub,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CDD_RECORDED',
        entityType: 'cdd_record',
        entityId: r.rows[0]!.id,
        payload: { partyId, risk: input.risk, pep: input.pep, idType: input.idType, reviewDue },
      });
      return { id: r.rows[0]!.id, reviewDue, needsApproval };
    });
  }

  async approveCdd(actor: WorkspaceClaims, matterId: string, cddId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const r = await client.query<{ needs_approval: boolean; approved_by_user_id: string | null; recorded_by_user_id: string; matter_id: string }>(
        'SELECT needs_approval, approved_by_user_id, recorded_by_user_id, matter_id FROM cdd_records WHERE id = $1 FOR UPDATE',
        [cddId],
      );
      const c = r.rows[0];
      if (!c || c.matter_id !== matterId) throw new NotFoundException('Due diligence record not found on this matter.');
      if (!c.needs_approval || c.approved_by_user_id) throw new ConflictException('Nothing to approve.');
      if (c.recorded_by_user_id === actor.sub) throw new ForbiddenException('Someone other than the person who recorded it must approve a high-risk client.');
      await client.query('UPDATE cdd_records SET approved_by_user_id = $1, approved_at = now() WHERE id = $2', [actor.sub, cddId]);
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CDD_HIGH_RISK_APPROVED',
        entityType: 'cdd_record',
        entityId: cddId,
        payload: {},
      });
      return { id: cddId, approved: true };
    });
  }

  // -------------------------------------------------------------------------
  // Firm view
  // -------------------------------------------------------------------------

  async overview(actor: WorkspaceClaims) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const today = lagosToday();
      const settings = await loadComplianceSettings(client, actor.tenantId);
      // Clients on open matters this person can see, with their latest due diligence.
      const clients = await client.query<{
        matter_id: string;
        reference_code: string;
        title: string;
        user_id: string;
        full_name: string;
        organization_name: string | null;
      }>(
        `SELECT m.id AS matter_id, m.reference_code, m.title, mp.user_id, u.full_name, mp.organization_name
           FROM matters m JOIN matter_parties mp ON mp.matter_id = m.id AND mp.party_role = 'CLIENT'
           JOIN users u ON u.id = mp.user_id
          WHERE m.status <> 'ARCHIVED' ORDER BY m.reference_code LIMIT 2000`,
      );
      const latest = await client.query<CddRow>(
        `SELECT DISTINCT ON (r.client_user_id) ${CDD_SQL.slice('SELECT '.length)} ORDER BY r.client_user_id, r.created_at DESC`,
      );
      const byUser = new Map(latest.rows.map((r) => [r.client_user_id, this.cddView(r, today)]));
      const gaps = clients.rows
        .map((c) => ({
          matterId: c.matter_id,
          matterReference: c.reference_code,
          matterTitle: c.title,
          client: c.organization_name ?? c.full_name,
          cdd: byUser.get(c.user_id) ?? null,
        }))
        .filter((g) => !g.cdd || g.cdd.status !== 'CURRENT');
      const highRisk = [...byUser.entries()]
        .filter(([, v]) => v.risk === 'HIGH')
        .map(([userId, v]) => ({ client: clients.rows.find((c) => c.user_id === userId)?.full_name ?? latest.rows.find((r) => r.client_user_id === userId)?.client_name ?? 'Client', ...v }));
      const cash = await client.query<{ id: string; matter_id: string; reference_code: string; amount_minor: string; currency: string; entry_date: string; counterparty: string; cash_note: string | null }>(
        `SELECT x.id, x.matter_id, m.reference_code, x.amount_minor::text, x.currency, to_char(x.entry_date,'YYYY-MM-DD') AS entry_date, x.counterparty, x.cash_note
           FROM client_money_entries x JOIN matters m ON m.id = x.matter_id
          WHERE x.received_as = 'CASH' AND x.status = 'POSTED' AND (x.currency <> 'NGN' OR x.amount_minor > $1 OR x.cash_note IS NOT NULL)
          ORDER BY x.entry_date DESC LIMIT 200`,
        [settings.cashLimitIndividualMinor],
      );
      const pending = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM conflict_checks WHERE status = 'PENDING'`);
      return {
        settings,
        canManage: hasStaffPermission(actor.staffRole, 'compliance:manage'),
        pendingChecks: pending.rows[0]!.n,
        cddGaps: gaps,
        highRisk,
        cashOverLimit: cash.rows.map((c) => ({
          id: c.id,
          matterId: c.matter_id,
          matterReference: c.reference_code,
          amountMinor: Number(c.amount_minor),
          currency: c.currency,
          date: c.entry_date,
          from: c.counterparty,
          note: c.cash_note,
        })),
      };
    });
  }

  async updateSettings(actor: WorkspaceClaims, raw: unknown) {
    const input = parseOrThrow(ComplianceSettingsSchema, raw);
    if (input.cashLimitCompanyMinor < input.cashLimitIndividualMinor) {
      throw new BadRequestException('cashLimitCompanyMinor: should not be below the individual limit.');
    }
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await client.query(
        `INSERT INTO compliance_settings (tenant_id, require_conflict_check, cash_limit_individual_minor, cash_limit_company_minor,
                                          cdd_review_months_high, cdd_review_months_standard, updated_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id) DO UPDATE SET require_conflict_check = EXCLUDED.require_conflict_check,
           cash_limit_individual_minor = EXCLUDED.cash_limit_individual_minor, cash_limit_company_minor = EXCLUDED.cash_limit_company_minor,
           cdd_review_months_high = EXCLUDED.cdd_review_months_high, cdd_review_months_standard = EXCLUDED.cdd_review_months_standard,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [
          actor.tenantId,
          input.requireConflictCheck,
          input.cashLimitIndividualMinor,
          input.cashLimitCompanyMinor,
          input.cddReviewMonthsHigh,
          input.cddReviewMonthsStandard,
          actor.sub,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId: null,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'COMPLIANCE_SETTINGS_CHANGED',
        entityType: 'tenant',
        entityId: actor.tenantId,
        payload: input,
      });
      return input;
    });
  }
}

interface CddRow {
  id: string;
  client_user_id: string;
  client_name: string;
  client_type: 'INDIVIDUAL' | 'COMPANY';
  id_type: string;
  id_last4: string;
  id_document_version_id: string | null;
  id_document_title: string | null;
  verified_on: string;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  pep: boolean;
  pep_note: string | null;
  source_of_funds: string | null;
  beneficial_owners: Array<{ name: string; percent: number }>;
  notes: string | null;
  review_due: string;
  needs_approval: boolean;
  recorded_by: string;
  approved_by: string | null;
}

const CDD_SQL = `SELECT r.id, r.client_user_id, cu.full_name AS client_name, r.client_type, r.id_type, r.id_last4, r.id_document_version_id,
  d.title AS id_document_title, to_char(r.verified_on,'YYYY-MM-DD') AS verified_on, r.risk, r.pep, r.pep_note, r.source_of_funds,
  r.beneficial_owners, r.notes, to_char(r.review_due,'YYYY-MM-DD') AS review_due, r.needs_approval, rb.full_name AS recorded_by,
  ab.full_name AS approved_by
  FROM cdd_records r
  JOIN users cu ON cu.id = r.client_user_id
  JOIN users rb ON rb.id = r.recorded_by_user_id
  LEFT JOIN users ab ON ab.id = r.approved_by_user_id
  LEFT JOIN document_versions v ON v.id = r.id_document_version_id
  LEFT JOIN documents d ON d.id = v.document_id`;

@Controller('api/v1')
export class ComplianceController {
  constructor(private readonly svc: ComplianceService) {}

  @Get('compliance/overview')
  @RequirePermissions('matter:read')
  overview(@CurrentWorkspaceUser() actor: WorkspaceClaims) {
    return this.svc.overview(actor);
  }

  @Post('compliance/settings')
  @HttpCode(200)
  @RequirePermissions('compliance:manage')
  settings(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Body() body: unknown) {
    return this.svc.updateSettings(actor, body);
  }

  @Get('compliance/conflict-checks')
  @RequirePermissions('conflict:search')
  list(@CurrentWorkspaceUser() actor: WorkspaceClaims) {
    return this.svc.listChecks(actor);
  }

  @Post('compliance/conflict-checks')
  @RequirePermissions('conflict:search')
  run(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Body() body: unknown) {
    return this.svc.runCheck(actor, body);
  }

  @Get('compliance/conflict-checks/:checkId')
  @RequirePermissions('conflict:search')
  get(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('checkId', new ParseUUIDPipe()) checkId: string) {
    return this.svc.getCheck(actor, checkId);
  }

  @Post('compliance/conflict-checks/:checkId/decision')
  @HttpCode(200)
  @RequirePermissions('compliance:manage')
  decide(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('checkId', new ParseUUIDPipe()) checkId: string, @Body() body: unknown) {
    return this.svc.decide(actor, checkId, body);
  }

  @Get('matters/:matterId/compliance')
  @RequirePermissions('matter:read')
  matter(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.matterCompliance(actor, matterId);
  }

  @Post('matters/:matterId/parties/:partyId/cdd')
  @RequirePermissions('cdd:record')
  recordCdd(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('partyId', new ParseUUIDPipe()) partyId: string,
    @Body() body: unknown,
  ) {
    return this.svc.recordCdd(actor, matterId, partyId, body);
  }

  @Post('matters/:matterId/cdd/:cddId/approve')
  @HttpCode(200)
  @RequirePermissions('compliance:manage')
  approve(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('cddId', new ParseUUIDPipe()) cddId: string,
  ) {
    return this.svc.approveCdd(actor, matterId, cddId);
  }
}

@Module({
  controllers: [ComplianceController],
  providers: [ComplianceService],
})
export class ComplianceModule {}
