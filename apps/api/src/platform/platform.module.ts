import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OnApplicationBootstrap,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { buildOtpAuthUri, generateTotpSecret, hashPassword } from '@legalos/crypto';
import { withPlatformContext, withSystemContext } from '@legalos/db';
import { AuthModule, AuthService } from '../auth/auth.module.js';
import {
  AnnouncementsService,
  PortalAnnouncementsController,
  WorkspaceAnnouncementsController,
} from './announcements.js';
import {
  AuditLedgerService,
  CryptoService,
  CurrentPlatformUser,
  DbService,
  PlatformOnly,
  RateLimiterService,
  type PlatformClaims,
} from '../security/security.module.js';

const TotpSchema = z.object({ totpCode: z.string().regex(/^\d{6}$/) });
const SuspendSchema = TotpSchema.extend({ reason: z.string().trim().min(5).max(500) });

type PlatformUserRow = {
  email: string;
  full_name: string;
  totp_enabled: boolean;
  totp_secret_encrypted: string | null;
  must_change_password: boolean;
  is_platform_admin: boolean;
};

/** Parses SUPERADMIN_EMAIL ("a@x.ng" or "a@x.ng, b@y.ng") into a normalised list. */
export function parseSuperadminEmails(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

@Injectable()
export class PlatformService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Platform');

  constructor(
    private readonly db: DbService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditLedgerService,
    private readonly rateLimiter: RateLimiterService,
    private readonly auth: AuthService,
  ) {}

  /**
   * Keeps platform administrators in step with SUPERADMIN_EMAIL. When the
   * variable is set, exactly those accounts are platform admins; a listed
   * account that doesn't exist yet is created from SUPERADMIN_INITIAL_PASSWORD
   * and must change that password and enrol MFA on first sign-in.
   */
  async onApplicationBootstrap() {
    const emails = parseSuperadminEmails(process.env.SUPERADMIN_EMAIL);
    if (!emails.length) return;
    await this.db.pool.query(
      `UPDATE users SET is_platform_admin = (email = ANY($1::text[]))
        WHERE is_platform_admin IS DISTINCT FROM (email = ANY($1::text[]))`,
      [emails],
    );
    const initial = process.env.SUPERADMIN_INITIAL_PASSWORD ?? '';
    for (const email of emails) {
      const existing = await this.db.pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (existing.rowCount) continue;
      if (initial.length < 12) {
        this.logger.warn(
          'A SUPERADMIN_EMAIL account does not exist and SUPERADMIN_INITIAL_PASSWORD is missing or shorter than 12 characters; it was not created.',
        );
        continue;
      }
      await this.db.pool.query(
        `INSERT INTO users (id, email, full_name, password_hash, totp_enabled, is_platform_admin, must_change_password)
         VALUES ($1, $2, $3, $4, false, true, true)
         ON CONFLICT (email) DO UPDATE SET is_platform_admin = true`,
        [randomUUID(), email, process.env.SUPERADMIN_NAME?.trim() || 'Platform administrator', await hashPassword(initial)],
      );
      this.logger.log('Created a platform administrator account from SUPERADMIN_EMAIL.');
    }
  }

  private async loadUser(userId: string): Promise<PlatformUserRow> {
    const res = await this.db.pool.query<PlatformUserRow>(
      `SELECT email, full_name, totp_enabled, totp_secret_encrypted, must_change_password, is_platform_admin
         FROM users WHERE id = $1`,
      [userId],
    );
    const row = res.rows[0];
    if (!row?.is_platform_admin) throw new ForbiddenException('PLATFORM_ACCESS_REVOKED');
    return row;
  }

  /** Workspace administration needs a changed password and enrolled MFA. */
  async requireReady(actor: PlatformClaims): Promise<PlatformUserRow> {
    const user = await this.loadUser(actor.sub);
    if (user.must_change_password) {
      throw new ForbiddenException('PASSWORD_CHANGE_REQUIRED: Change the initial password first.');
    }
    if (!user.totp_enabled || !user.totp_secret_encrypted) {
      throw new ForbiddenException('MFA_NOT_PROVISIONED: Set up an authenticator app first.');
    }
    return user;
  }

  async me(actor: PlatformClaims) {
    const user = await this.loadUser(actor.sub);
    return {
      id: actor.sub,
      email: user.email,
      fullName: user.full_name,
      mfaEnabled: user.totp_enabled,
      mustChangePassword: user.must_change_password,
    };
  }

  changePassword(actor: PlatformClaims, body: unknown) {
    return this.auth.changePassword(actor, body);
  }

  async setupMfa(actor: PlatformClaims) {
    this.rateLimiter.assertWithinLimit({ key: `platform-mfa:${actor.sub}`, maxRequests: 10, windowMs: 60_000 });
    const user = await this.loadUser(actor.sub);
    if (user.totp_enabled) throw new BadRequestException('MFA is already enabled.');
    const secret = generateTotpSecret();
    await this.db.pool.query(
      'UPDATE users SET totp_secret_encrypted = $1 WHERE id = $2 AND totp_enabled = false',
      [this.crypto.encryptUserTotpSecret(actor.sub, secret), actor.sub],
    );
    return {
      totpSecretBase32: secret,
      otpAuthUri: buildOtpAuthUri({ secretBase32: secret, accountEmail: user.email }),
    };
  }

  async enableMfa(actor: PlatformClaims, body: unknown) {
    const parsed = TotpSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    this.rateLimiter.assertWithinLimit({ key: `platform-mfa:${actor.sub}`, maxRequests: 10, windowMs: 60_000 });
    const user = await this.loadUser(actor.sub);
    if (user.totp_enabled) return { mfaEnabled: true };
    if (!user.totp_secret_encrypted) throw new BadRequestException('Start MFA setup first.');
    await this.auth.verifyAndConsumeStepUpTotp(actor.sub, user.totp_secret_encrypted, parsed.data.totpCode);
    await this.db.pool.query('UPDATE users SET totp_enabled = true WHERE id = $1', [actor.sub]);
    return { mfaEnabled: true };
  }

  async listWorkspaces(actor: PlatformClaims) {
    await this.requireReady(actor);
    const rows = await withPlatformContext(this.db.pool, actor.sub, async (client) => {
      const res = await client.query('SELECT * FROM platform_workspace_overview()');
      return res.rows as Array<Record<string, unknown>>;
    });
    return rows.map((r) => ({
      id: r.tenant_id,
      name: r.name,
      tenantType: r.tenant_type,
      jurisdiction: r.jurisdiction,
      createdAt: r.created_at,
      suspendedAt: r.suspended_at,
      suspendedReason: r.suspended_reason,
      activeStaff: r.active_staff,
      matterCount: r.matter_count,
      openObligations: r.open_obligations,
      lastActivityAt: r.last_activity_at,
    }));
  }

  private async setSuspension(
    actor: PlatformClaims,
    tenantId: string,
    body: unknown,
    suspend: boolean,
  ) {
    const parsed = (suspend ? SuspendSchema : TotpSchema).safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    this.rateLimiter.assertWithinLimit({ key: `platform-suspend:${actor.sub}`, maxRequests: 20, windowMs: 60_000 });
    const user = await this.requireReady(actor);
    await this.auth.verifyAndConsumeStepUpTotp(actor.sub, user.totp_secret_encrypted!, parsed.data.totpCode);
    const reason = suspend ? (parsed.data as z.infer<typeof SuspendSchema>).reason : null;

    return withSystemContext(this.db.pool, tenantId, async (client) => {
      const res = await client.query<{ name: string }>(
        suspend
          ? `UPDATE tenants SET suspended_at = now(), suspended_reason = $2
              WHERE id = $1 AND suspended_at IS NULL RETURNING name`
          : `UPDATE tenants SET suspended_at = NULL, suspended_reason = NULL
              WHERE id = $1 AND suspended_at IS NOT NULL RETURNING name`,
        suspend ? [tenantId, reason] : [tenantId],
      );
      if (!res.rowCount) {
        const exists = await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
        if (!exists.rowCount) throw new NotFoundException('Workspace not found.');
        throw new BadRequestException(suspend ? 'Workspace is already suspended.' : 'Workspace is not suspended.');
      }
      if (suspend) {
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
            WHERE tenant_id = $1 AND session_mode = 'WORKSPACE' AND revoked_at IS NULL`,
          [tenantId],
        );
      }
      await this.audit.appendEvent(client, {
        tenantId,
        actorUserId: actor.sub,
        actorMode: 'SYSTEM',
        action: suspend ? 'PLATFORM_WORKSPACE_SUSPENDED' : 'PLATFORM_WORKSPACE_REINSTATED',
        entityType: 'tenant',
        entityId: tenantId,
        payload: { platformAdminEmail: user.email, ...(reason ? { reason } : {}) },
      });
      return { id: tenantId, name: res.rows[0]!.name, suspended: suspend };
    });
  }

  suspend(actor: PlatformClaims, tenantId: string, body: unknown) {
    return this.setSuspension(actor, tenantId, body, true);
  }

  reinstate(actor: PlatformClaims, tenantId: string, body: unknown) {
    return this.setSuspension(actor, tenantId, body, false);
  }

  /** For high-impact platform actions: a ready admin plus a fresh authenticator code. */
  async verifyAdminCode(actor: PlatformClaims, code: string): Promise<void> {
    const user = await this.requireReady(actor);
    // Caps guessing at the code, across every action that asks for it.
    this.rateLimiter.assertWithinLimit({ key: `platform-code:${actor.sub}`, maxRequests: 10, windowMs: 5 * 60_000 });
    await this.auth.verifyAndConsumeStepUpTotp(actor.sub, user.totp_secret_encrypted!, code);
  }
}

@PlatformOnly()
@Controller('api/v1/platform')
export class PlatformController {
  constructor(
    private readonly platform: PlatformService,
    private readonly announcements: AnnouncementsService,
  ) {}

  @Get('announcements')
  async listAnnouncements(@CurrentPlatformUser() user: PlatformClaims) {
    await this.platform.requireReady(user);
    return this.announcements.list(user);
  }

  @Post('announcements')
  postAnnouncement(@CurrentPlatformUser() user: PlatformClaims, @Body() body: unknown) {
    return this.announcements.post(user, body, (_id, code) => this.platform.verifyAdminCode(user, code));
  }

  @Post('announcements/:id/withdraw')
  withdrawAnnouncement(
    @CurrentPlatformUser() user: PlatformClaims,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.announcements.withdraw(user, id, body, (_id, code) => this.platform.verifyAdminCode(user, code));
  }

  @Get('me')
  me(@CurrentPlatformUser() user: PlatformClaims) {
    return this.platform.me(user);
  }

  @Post('password/change')
  changePassword(@CurrentPlatformUser() user: PlatformClaims, @Body() body: unknown) {
    return this.platform.changePassword(user, body);
  }

  @Post('mfa/setup')
  setupMfa(@CurrentPlatformUser() user: PlatformClaims) {
    return this.platform.setupMfa(user);
  }

  @Post('mfa/enable')
  enableMfa(@CurrentPlatformUser() user: PlatformClaims, @Body() body: unknown) {
    return this.platform.enableMfa(user, body);
  }

  @Get('workspaces')
  workspaces(@CurrentPlatformUser() user: PlatformClaims) {
    return this.platform.listWorkspaces(user);
  }

  @Post('workspaces/:id/suspend')
  suspend(
    @CurrentPlatformUser() user: PlatformClaims,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.platform.suspend(user, id, body);
  }

  @Post('workspaces/:id/reinstate')
  reinstate(
    @CurrentPlatformUser() user: PlatformClaims,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    return this.platform.reinstate(user, id, body);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [PlatformController, WorkspaceAnnouncementsController, PortalAnnouncementsController],
  providers: [PlatformService, AnnouncementsService],
  exports: [AnnouncementsService],
})
export class PlatformModule {}
