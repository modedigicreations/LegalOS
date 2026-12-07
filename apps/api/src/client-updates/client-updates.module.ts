import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  CLIENT_UPDATE_KIND_LABELS,
  ClientUpdateSettingsSchema,
  DAILY_MANUAL_UPDATE_LIMIT,
  PortalWhatsappPreferenceSchema,
  SendClientUpdateSchema,
  StaffWhatsappConsentSchema,
  UPDATE_AUDIENCE_ROLES,
  whatsappText,
  type ClientUpdateKind,
} from '@legalos/contracts';
import { withPortalContext, withWorkspaceContext } from '@legalos/db';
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
import { publicWebUrl } from '../account/account.module.js';

/**
 * Client updates. Each update is a row in the client's portal feed. For each
 * person in its audience who has agreed to WhatsApp, a delivery is queued in
 * the same transaction and sent by ClientUpdateSenderService.
 */

const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 15, 60, 180];

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new BadRequestException(first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input.');
  }
  return parsed.data;
}

const AUDIENCE = new Set<string>(UPDATE_AUDIENCE_ROLES);

/**
 * Adds an update to a matter's feed and queues WhatsApp for everyone in the
 * audience who agreed. Runs inside the caller's workspace transaction.
 */
export async function queueClientUpdate(
  client: PoolClient,
  u: { tenantId: string; matterId: string; kind: ClientUpdateKind; body: string; audienceRoles: string[]; createdByUserId: string | null },
): Promise<{ id: string; whatsappQueued: number }> {
  const roles = [...new Set(u.audienceRoles.filter((r) => AUDIENCE.has(r)))];
  if (!roles.length) throw new BadRequestException('audienceRoles: choose who should receive it.');
  const body = u.body.trim().slice(0, 1000);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO client_updates (tenant_id, matter_id, kind, body, audience_roles, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [u.tenantId, u.matterId, u.kind, body, roles, u.createdByUserId],
  );
  const updateId = ins.rows[0]!.id;
  const ctx = await client.query<{ firm: string; reference: string }>(
    `SELECT t.name AS firm, m.reference_code AS reference FROM matters m JOIN tenants t ON t.id = m.tenant_id WHERE m.id = $1`,
    [u.matterId],
  );
  const { firm, reference } = ctx.rows[0]!;
  const portalUrl = `${publicWebUrl()}/portal/matters/${u.matterId}`;
  const text = whatsappText({ firmName: firm, reference, body, portalUrl });
  const queued = await client.query(
    `INSERT INTO client_update_deliveries (tenant_id, matter_id, update_id, contact_id, phone_e164, message_text, template_data)
     SELECT DISTINCT ON (c.id) $1, $2, $3, c.id, c.phone_e164, $4, $5::jsonb
       FROM whatsapp_contacts c
       JOIN matter_parties mp ON mp.id = c.party_id
      WHERE c.matter_id = $2 AND c.opted_in AND mp.party_role = ANY($6::text[])`,
    [u.tenantId, u.matterId, updateId, text, JSON.stringify({ firm, reference, message: body, link: portalUrl }), roles],
  );
  return { id: updateId, whatsappQueued: queued.rowCount ?? 0 };
}

/**
 * For events elsewhere in LegalOS (court dates, fee notes, completion,
 * CAC filings): sends an update only when the firm has turned automatic
 * updates on for the matter, and only to people who can already see the event.
 */
export async function queueAutomaticUpdate(
  client: PoolClient,
  u: { tenantId: string; matterId: string; kind: Exclude<ClientUpdateKind, 'MANUAL'>; body: string; audienceRoles: string[] },
): Promise<void> {
  if (!u.audienceRoles.length) return;
  const on = await client.query<{ whatsapp_auto_updates: boolean }>('SELECT whatsapp_auto_updates FROM matters WHERE id = $1', [u.matterId]);
  if (!on.rows[0]?.whatsapp_auto_updates) return;
  await queueClientUpdate(client, { ...u, createdByUserId: null });
}

interface ContactRow {
  party_id: string;
  full_name: string;
  party_role: string;
  portal_access_enabled: boolean;
  party_phone: string | null;
  contact_id: string | null;
  phone_e164: string | null;
  opted_in: boolean | null;
  consent_source: string | null;
  consent_note: string | null;
  consent_at: Date | null;
  client_opted_out_at: Date | null;
}

@Injectable()
export class ClientUpdatesService {
  constructor(
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
    private readonly infra: InfrastructureService,
  ) {}

  private ctx(actor: WorkspaceClaims) {
    return { tenantId: actor.tenantId, userId: actor.sub };
  }

  private async matter(client: PoolClient, matterId: string) {
    const r = await client.query<{ id: string; status: string; whatsapp_auto_updates: boolean }>(
      'SELECT id, status, whatsapp_auto_updates FROM matters WHERE id = $1',
      [matterId],
    );
    if (!r.rows[0]) throw new NotFoundException('Matter not found.');
    return r.rows[0];
  }

  async forMatter(actor: WorkspaceClaims, matterId: string) {
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      const contacts = await client.query<ContactRow>(
        `SELECT mp.id AS party_id, u.full_name, mp.party_role, mp.portal_access_enabled, mp.phone_whatsapp AS party_phone,
                c.id AS contact_id, c.phone_e164, c.opted_in, c.consent_source, c.consent_note, c.consent_at, c.client_opted_out_at
           FROM matter_parties mp
           JOIN users u ON u.id = mp.user_id
           LEFT JOIN whatsapp_contacts c ON c.party_id = mp.id
          WHERE mp.matter_id = $1
          ORDER BY mp.party_role, u.full_name`,
        [matterId],
      );
      const updates = await client.query<{
        id: string;
        kind: ClientUpdateKind;
        body: string;
        audience_roles: string[];
        created_at: Date;
        author: string | null;
      }>(
        `SELECT cu.id, cu.kind, cu.body, cu.audience_roles, cu.created_at, u.full_name AS author
           FROM client_updates cu LEFT JOIN users u ON u.id = cu.created_by_user_id
          WHERE cu.matter_id = $1 ORDER BY cu.created_at DESC LIMIT 100`,
        [matterId],
      );
      const deliveries = await client.query<{ update_id: string; full_name: string; status: string; last_error: string | null; sent_at: Date | null }>(
        `SELECT d.update_id, u.full_name, d.status, d.last_error, d.sent_at
           FROM client_update_deliveries d
           JOIN whatsapp_contacts c ON c.id = d.contact_id
           JOIN users u ON u.id = c.user_id
          WHERE d.matter_id = $1 AND d.update_id = ANY($2::uuid[])`,
        [matterId, updates.rows.map((x) => x.id)],
      );
      return {
        settings: { autoUpdates: m.whatsapp_auto_updates, whatsappReady: this.infra.notifications.isConfigured('WHATSAPP') },
        contacts: contacts.rows
          .filter((c) => AUDIENCE.has(c.party_role))
          .map((c) => ({
            partyId: c.party_id,
            fullName: c.full_name,
            partyRole: c.party_role,
            portalAccess: c.portal_access_enabled,
            phone: c.phone_e164 ?? c.party_phone,
            optedIn: !!c.opted_in,
            consentSource: c.consent_source,
            consentNote: c.consent_note,
            consentAt: c.consent_at?.toISOString() ?? null,
            clientOptedOutAt: c.client_opted_out_at?.toISOString() ?? null,
          })),
        updates: updates.rows.map((x) => ({
          id: x.id,
          kind: x.kind,
          kindLabel: CLIENT_UPDATE_KIND_LABELS[x.kind],
          body: x.body,
          audienceRoles: x.audience_roles,
          createdAt: x.created_at.toISOString(),
          author: x.author,
          deliveries: deliveries.rows
            .filter((d) => d.update_id === x.id)
            .map((d) => ({ name: d.full_name, status: d.status, error: d.last_error, sentAt: d.sent_at?.toISOString() ?? null })),
        })),
      };
    });
  }

  async send(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(SendClientUpdateSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      const m = await this.matter(client, matterId);
      if (m.status === 'ARCHIVED') throw new ConflictException('This matter is archived.');
      // One send at a time per matter, so the daily limit holds.
      await client.query('SELECT 1 FROM matters WHERE id = $1 FOR UPDATE', [matterId]);
      const today = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM client_updates
          WHERE matter_id = $1 AND kind = 'MANUAL'
            AND created_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos'`,
        [matterId],
      );
      if (today.rows[0]!.n >= DAILY_MANUAL_UPDATE_LIMIT) {
        throw new ConflictException(`This matter has sent ${DAILY_MANUAL_UPDATE_LIMIT} updates today. Try again tomorrow.`);
      }
      const r = await queueClientUpdate(client, {
        tenantId: actor.tenantId,
        matterId,
        kind: 'MANUAL',
        body: input.body,
        audienceRoles: input.audienceRoles,
        createdByUserId: actor.sub,
      });
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_UPDATE_SENT',
        entityType: 'client_update',
        entityId: r.id,
        payload: { audienceRoles: input.audienceRoles, whatsappQueued: r.whatsappQueued, length: input.body.length },
      });
      return { ...r, whatsappReady: this.infra.notifications.isConfigured('WHATSAPP') };
    });
  }

  async settings(actor: WorkspaceClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(ClientUpdateSettingsSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      await client.query('UPDATE matters SET whatsapp_auto_updates = $1 WHERE id = $2', [input.autoUpdates, matterId]);
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: 'CLIENT_UPDATE_SETTINGS_CHANGED',
        entityType: 'matter',
        entityId: matterId,
        payload: input,
      });
      return input;
    });
  }

  async staffConsent(actor: WorkspaceClaims, matterId: string, partyId: string, raw: unknown) {
    const input = parseOrThrow(StaffWhatsappConsentSchema, raw);
    return withWorkspaceContext(this.db.pool, this.ctx(actor), async (client) => {
      await this.matter(client, matterId);
      const p = await client.query<{ id: string; user_id: string; party_role: string; phone_whatsapp: string | null }>(
        'SELECT id, user_id, party_role, phone_whatsapp FROM matter_parties WHERE id = $1 AND matter_id = $2',
        [partyId, matterId],
      );
      const party = p.rows[0];
      if (!party) throw new NotFoundException('Not a party on this matter.');
      if (!AUDIENCE.has(party.party_role)) throw new BadRequestException('Updates are not sent to this party.');
      const cur = await client.query<{ id: string; phone_e164: string | null; client_opted_out_at: Date | null }>(
        'SELECT id, phone_e164, client_opted_out_at FROM whatsapp_contacts WHERE party_id = $1 FOR UPDATE',
        [partyId],
      );
      const existing = cur.rows[0];
      if (input.optIn && existing?.client_opted_out_at) {
        throw new ConflictException('They turned WhatsApp updates off in their portal. Only they can turn them back on.');
      }
      const phone = input.phone ?? existing?.phone_e164 ?? null;
      if (input.optIn && !phone) throw new BadRequestException('phone: enter their WhatsApp number.');
      await client.query(
        `INSERT INTO whatsapp_contacts (tenant_id, matter_id, party_id, user_id, phone_e164, opted_in, consent_source, consent_note,
                                        consent_at, updated_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (party_id) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, opted_in = EXCLUDED.opted_in,
           consent_source = EXCLUDED.consent_source, consent_note = EXCLUDED.consent_note, consent_at = EXCLUDED.consent_at,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
        [
          actor.tenantId,
          matterId,
          partyId,
          party.user_id,
          phone,
          input.optIn,
          input.optIn ? 'STAFF_RECORDED' : null,
          input.optIn ? input.consentNote : input.consentNote ?? null,
          input.optIn ? new Date() : null,
          actor.sub,
        ],
      );
      await this.audit.appendEvent(client, {
        tenantId: actor.tenantId,
        matterId,
        actorUserId: actor.sub,
        actorMode: 'WORKSPACE',
        action: input.optIn ? 'WHATSAPP_CONSENT_RECORDED' : 'WHATSAPP_CONSENT_WITHDRAWN',
        entityType: 'matter_party',
        entityId: partyId,
        payload: { phoneLast4: phone?.slice(-4) ?? null, note: input.consentNote ?? null },
      });
      return { partyId, optedIn: input.optIn };
    });
  }

  // -------------------------------------------------------------------------
  // Portal
  // -------------------------------------------------------------------------

  async portalView(portal: PortalClaims, matterId: string) {
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const parties = await client.query<{ id: string; party_role: string; phone_whatsapp: string | null }>(
        'SELECT id, party_role, phone_whatsapp FROM matter_parties WHERE matter_id = $1 AND user_id = $2',
        [matterId, portal.sub],
      );
      if (!parties.rowCount) throw new NotFoundException('Matter not found.');
      const updates = await client.query<{ id: string; kind: ClientUpdateKind; body: string; created_at: Date }>(
        'SELECT id, kind, body, created_at FROM client_updates WHERE matter_id = $1 ORDER BY created_at DESC LIMIT 50',
        [matterId],
      );
      const eligible = parties.rows.filter((p) => AUDIENCE.has(p.party_role));
      const contacts = await client.query<{ phone_e164: string | null; opted_in: boolean }>(
        'SELECT phone_e164, opted_in FROM whatsapp_contacts WHERE matter_id = $1 AND party_id = ANY($2::uuid[])',
        [matterId, eligible.map((p) => p.id)],
      );
      return {
        updates: updates.rows.map((u) => ({ id: u.id, kindLabel: CLIENT_UPDATE_KIND_LABELS[u.kind], body: u.body, createdAt: u.created_at.toISOString() })),
        whatsapp: eligible.length
          ? {
              optedIn: contacts.rows.some((c) => c.opted_in),
              phone: contacts.rows.find((c) => c.phone_e164)?.phone_e164 ?? eligible.find((p) => p.phone_whatsapp)?.phone_whatsapp ?? null,
            }
          : null,
      };
    });
  }

  async portalPreference(portal: PortalClaims, matterId: string, raw: unknown) {
    const input = parseOrThrow(PortalWhatsappPreferenceSchema, raw);
    return withPortalContext(this.db.pool, { userId: portal.sub }, async (client) => {
      const parties = await client.query<{ id: string; tenant_id: string; party_role: string }>(
        'SELECT id, tenant_id, party_role FROM matter_parties WHERE matter_id = $1 AND user_id = $2',
        [matterId, portal.sub],
      );
      const eligible = parties.rows.filter((p) => AUDIENCE.has(p.party_role));
      if (!parties.rowCount) throw new NotFoundException('Matter not found.');
      if (!eligible.length) throw new BadRequestException('Updates are not sent to you on this matter.');
      for (const p of eligible) {
        await client.query(
          `INSERT INTO whatsapp_contacts (tenant_id, matter_id, party_id, user_id, phone_e164, opted_in, consent_source, consent_note,
                                          consent_at, client_opted_out_at, updated_by_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$4)
           ON CONFLICT (party_id) DO UPDATE SET phone_e164 = coalesce(EXCLUDED.phone_e164, whatsapp_contacts.phone_e164),
             opted_in = EXCLUDED.opted_in, consent_source = coalesce(EXCLUDED.consent_source, whatsapp_contacts.consent_source),
             consent_note = coalesce(EXCLUDED.consent_note, whatsapp_contacts.consent_note),
             consent_at = coalesce(EXCLUDED.consent_at, whatsapp_contacts.consent_at),
             client_opted_out_at = EXCLUDED.client_opted_out_at, updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = now()`,
          [
            p.tenant_id,
            matterId,
            p.id,
            portal.sub,
            input.phone ?? null,
            input.optIn,
            input.optIn ? 'PORTAL' : null,
            input.optIn ? 'Turned on by the client in their portal' : null,
            input.optIn ? new Date() : null,
            input.optIn ? null : new Date(),
          ],
        );
        await this.audit.appendEvent(client, {
          tenantId: p.tenant_id,
          matterId,
          actorUserId: portal.sub,
          actorMode: 'PORTAL',
          action: input.optIn ? 'WHATSAPP_CONSENT_RECORDED' : 'WHATSAPP_CONSENT_WITHDRAWN',
          entityType: 'matter_party',
          entityId: p.id,
          payload: { source: 'PORTAL', phoneLast4: input.phone?.slice(-4) ?? null },
        });
      }
      return { optedIn: input.optIn };
    });
  }
}

export interface ClientUpdateSweepResult {
  claimed: number;
  sent: number;
  retrying: number;
  failed: number;
  notConfigured: number;
}

/**
 * Sends queued WhatsApp updates. Safe on several instances (SKIP LOCKED with a
 * lease). Interval: CLIENT_UPDATE_SWEEP_INTERVAL_MS (default 30s; 0 turns the
 * timer off, runOnce can still be called).
 */
@Injectable()
export class ClientUpdateSenderService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('ClientUpdates');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: DbService,
    private readonly infra: InfrastructureService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(process.env.CLIENT_UPDATE_SWEEP_INTERVAL_MS ?? 30_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err: unknown) =>
        this.logger.error(`Client update sweep failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(now: Date = new Date()): Promise<ClientUpdateSweepResult> {
    const result: ClientUpdateSweepResult = { claimed: 0, sent: 0, retrying: 0, failed: 0, notConfigured: 0 };
    if (this.running) return result;
    this.running = true;
    try {
      const ready = this.infra.notifications.isConfigured('WHATSAPP');
      for (let batch = 0; batch < 20; batch += 1) {
        const claimed = await this.db.pool.query<{
          id: string;
          phone_e164: string;
          message_text: string;
          template_data: Record<string, string>;
          attempts: number;
        }>('SELECT * FROM legalos_claim_client_update_deliveries($1, $2, $3)', [now.toISOString(), 50, 300]);
        if (claimed.rows.length === 0) break;
        result.claimed += claimed.rows.length;
        for (const row of claimed.rows) {
          let outcome: 'SENT' | 'FAILED' | 'NOT_CONFIGURED' = 'NOT_CONFIGURED';
          let providerId: string | null = null;
          let error: string | null = 'WhatsApp is not set up for this LegalOS server.';
          if (ready) {
            try {
              const sent = await this.infra.notifications.dispatch({
                channel: 'WHATSAPP',
                to: row.phone_e164,
                subject: 'Update on your matter',
                body: row.message_text,
                idempotencyKey: `client-update:${row.id}`,
                templateData: row.template_data,
              });
              outcome = 'SENT';
              providerId = sent.providerMessageId;
              error = null;
            } catch (err) {
              outcome = 'FAILED';
              error = err instanceof Error ? err.message : String(err);
            }
          }
          const backoff = BACKOFF_MINUTES[Math.min(row.attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60;
          const done = await this.db.pool.query<{ status: string | null }>(
            'SELECT legalos_complete_client_update_delivery($1, $2, $3, $4, $5, $6) AS status',
            [row.id, outcome, providerId, error, MAX_ATTEMPTS, new Date(now.getTime() + backoff * 60_000).toISOString()],
          );
          const status = done.rows[0]?.status;
          if (status === 'SENT') result.sent += 1;
          else if (status === 'FAILED') result.failed += 1;
          else if (status === 'NOT_CONFIGURED') result.notConfigured += 1;
          else if (status === 'PENDING') result.retrying += 1;
        }
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}

@Controller('api/v1')
export class ClientUpdatesController {
  constructor(private readonly svc: ClientUpdatesService) {}

  @Get('matters/:matterId/updates')
  @RequirePermissions('matter:read')
  list(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.forMatter(actor, matterId);
  }

  @Post('matters/:matterId/updates')
  @RequirePermissions('matter:update')
  send(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.svc.send(actor, matterId, body);
  }

  @Post('matters/:matterId/updates/settings')
  @HttpCode(200)
  @RequirePermissions('matter:update')
  settings(@CurrentWorkspaceUser() actor: WorkspaceClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.svc.settings(actor, matterId, body);
  }

  @Post('matters/:matterId/parties/:partyId/whatsapp')
  @HttpCode(200)
  @RequirePermissions('matter:update')
  consent(
    @CurrentWorkspaceUser() actor: WorkspaceClaims,
    @Param('matterId', new ParseUUIDPipe()) matterId: string,
    @Param('partyId', new ParseUUIDPipe()) partyId: string,
    @Body() body: unknown,
  ) {
    return this.svc.staffConsent(actor, matterId, partyId, body);
  }
}

@PortalOnly()
@Controller('api/v1/portal')
export class PortalClientUpdatesController {
  constructor(private readonly svc: ClientUpdatesService) {}

  @Get('matters/:matterId/updates')
  view(@CurrentPortalUser() user: PortalClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string) {
    return this.svc.portalView(user, matterId);
  }

  @Post('matters/:matterId/whatsapp')
  @HttpCode(200)
  preference(@CurrentPortalUser() user: PortalClaims, @Param('matterId', new ParseUUIDPipe()) matterId: string, @Body() body: unknown) {
    return this.svc.portalPreference(user, matterId, body);
  }
}

@Module({
  controllers: [ClientUpdatesController, PortalClientUpdatesController],
  providers: [ClientUpdatesService, ClientUpdateSenderService],
})
export class ClientUpdatesModule {}
