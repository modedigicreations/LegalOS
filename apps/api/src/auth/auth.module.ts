import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  LegalModuleSchema,
  LoginSchema,
  RegisterTenantSchema,
  StaffRoleSchema,
  StepUpMfaSchema,
} from '@legalos/contracts';
import {
  buildOtpAuthUri,
  generateOpaqueToken,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from '@legalos/crypto';
import { withBootstrapContext, withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  CurrentWorkspaceUser,
  DbService,
  Public,
  RequirePermissions,
  type WorkspaceClaims,
} from '../security/security.module.js';

const InviteStaffSchema = z.object({
  email: z.string().email(),
  fullName: z.string().min(2).max(120),
  password: z.string().min(12).max(128),
  staffRole: StaffRoleSchema,
});

const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(16),
});

const EnableMfaSchema = z.object({
  totpCode: z.string().regex(/^\d{6}$/),
});

const EnableTenantModuleSchema = z.object({
  module: LegalModuleSchema,
});

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DbService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditLedgerService,
  ) {}

  private async issueRefreshToken(params: {
    userId: string;
    tenantId: string | null;
    sessionMode: 'WORKSPACE' | 'PORTAL';
    familyId?: string;
  }): Promise<string> {
    const raw = generateOpaqueToken(32);
    const tokenHash = sha256Hex(raw);
    const familyId = params.familyId ?? randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

    await this.db.pool.query(
      `INSERT INTO refresh_tokens (
        family_id, user_id, tenant_id, session_mode, token_hash, expires_at
      ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`,
      [
        familyId,
        params.userId,
        params.tenantId,
        params.sessionMode,
        tokenHash,
        expiresAt,
      ],
    );
    return raw;
  }

  async registerTenant(rawBody: unknown) {
    const parsed = RegisterTenantSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.adminEmail.toLowerCase().trim();

    const tenantId = randomUUID();
    const wrappedDek = this.crypto.createTenantWrappedDek(tenantId);
    const passwordHash = await hashPassword(input.adminPassword);
    const totpSecret = generateTotpSecret();
    const slug = `${input.tenantName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)}-${tenantId.slice(0, 8)}`;

    const created = await withBootstrapContext(
      this.db.pool,
      tenantId,
      async (client) => {
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM users WHERE email = $1',
          [normalizedEmail],
        );
        if (existing.rows.length > 0) {
          throw new ConflictException('Email is already registered.');
        }

        const userRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, totp_secret_base32, totp_enabled)
           VALUES ($1,$2,$3,$4,true)
           RETURNING id`,
          [normalizedEmail, input.adminFullName, passwordHash, totpSecret],
        );
        const userId = userRes.rows[0]!.id;

        await client.query(
          `INSERT INTO tenants (
            id, name, slug, tenant_type, jurisdiction, default_currency, wrapped_dek, require_mfa_step_up
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            tenantId,
            input.tenantName,
            slug,
            input.tenantType,
            input.jurisdiction,
            input.defaultCurrency,
            wrappedDek,
            input.requireMfaStepUp,
          ],
        );

        for (const mod of input.enabledModules) {
          await client.query(
            `INSERT INTO tenant_modules (tenant_id, module, enabled_by_user_id)
             VALUES ($1,$2,$3)
             ON CONFLICT (tenant_id, module) DO NOTHING`,
            [tenantId, mod, userId],
          );
        }

        await client.query(
          `INSERT INTO tenant_members (tenant_id, user_id, staff_role)
           VALUES ($1,$2,'MANAGING_PARTNER')`,
          [tenantId, userId],
        );

        await this.audit.appendEvent(client, {
          tenantId,
          actorUserId: userId,
          actorMode: 'WORKSPACE',
          action: 'TENANT_BOOTSTRAPPED',
          entityType: 'tenant',
          entityId: tenantId,
          payload: {
            tenantName: input.tenantName,
            tenantType: input.tenantType,
            jurisdiction: input.jurisdiction,
            enabledModules: input.enabledModules,
          },
        });

        return { userId };
      },
    );

    const accessToken = await this.crypto.signAccessJwt({
      mode: 'WORKSPACE',
      sub: created.userId,
      email: normalizedEmail,
      tenantId,
      staffRole: 'MANAGING_PARTNER',
      mfaEnabled: true,
    });
    const refreshToken = await this.issueRefreshToken({
      userId: created.userId,
      tenantId,
      sessionMode: 'WORKSPACE',
    });

    return {
      tenant: {
        id: tenantId,
        name: input.tenantName,
        slug,
        tenantType: input.tenantType,
        jurisdiction: input.jurisdiction,
        defaultCurrency: input.defaultCurrency,
        enabledModules: input.enabledModules,
        requireMfaStepUp: input.requireMfaStepUp,
      },
      user: {
        id: created.userId,
        email: normalizedEmail,
        fullName: input.adminFullName,
        staffRole: 'MANAGING_PARTNER' as const,
      },
      mfaProvisioning: {
        totpSecretBase32: totpSecret,
        otpAuthUri: buildOtpAuthUri({
          secretBase32: totpSecret,
          accountEmail: normalizedEmail,
        }),
      },
      accessToken,
      refreshToken,
    };
  }

  async loginWorkspace(rawBody: unknown) {
    const parsed = LoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.email.toLowerCase().trim();

    const userRes = await this.db.pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      totp_secret_base32: string | null;
      totp_enabled: boolean;
    }>('SELECT * FROM users WHERE email = $1', [normalizedEmail]);

    const user = userRes.rows[0];
    if (!user || !(await verifyPassword(input.password, user.password_hash))) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    if (user.totp_enabled && user.totp_secret_base32) {
      if (
        !input.totpCode ||
        !verifyTotpCode(user.totp_secret_base32, input.totpCode)
      ) {
        throw new UnauthorizedException(
          'MFA_TOTP_REQUIRED: Valid 6-digit authenticator code is required.',
        );
      }
    }

    const memberRes = await this.db.pool.query<{
      tenant_id: string;
      staff_role: WorkspaceClaims['staffRole'];
      tenant_name: string;
      tenant_type: string;
    }>(
      `SELECT tm.tenant_id, tm.staff_role, t.name AS tenant_name, t.tenant_type
       FROM tenant_members tm
       JOIN tenants t ON t.id = tm.tenant_id
       WHERE tm.user_id = $1 AND tm.is_active = true
         AND ($2::uuid IS NULL OR tm.tenant_id = $2::uuid)
       ORDER BY tm.created_at ASC`,
      [user.id, input.tenantId ?? null],
    );

    const membership = memberRes.rows[0];
    if (!membership) {
      throw new ForbiddenException(
        'No active workspace membership found for this account.',
      );
    }

    const accessToken = await this.crypto.signAccessJwt({
      mode: 'WORKSPACE',
      sub: user.id,
      email: user.email,
      tenantId: membership.tenant_id,
      staffRole: membership.staff_role,
      mfaEnabled: user.totp_enabled,
    });
    const refreshToken = await this.issueRefreshToken({
      userId: user.id,
      tenantId: membership.tenant_id,
      sessionMode: 'WORKSPACE',
    });

    return {
      mode: 'WORKSPACE' as const,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
        staffRole: membership.staff_role,
      },
      tenant: {
        id: membership.tenant_id,
        name: membership.tenant_name,
        tenantType: membership.tenant_type,
      },
      accessToken,
      refreshToken,
    };
  }

  async loginPortal(rawBody: unknown) {
    const parsed = LoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.email.toLowerCase().trim();

    const userRes = await this.db.pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      totp_secret_base32: string | null;
      totp_enabled: boolean;
    }>('SELECT * FROM users WHERE email = $1', [normalizedEmail]);

    const user = userRes.rows[0];
    if (!user || !(await verifyPassword(input.password, user.password_hash))) {
      throw new UnauthorizedException('Invalid portal credentials.');
    }

    if (user.totp_enabled && user.totp_secret_base32 && input.totpCode) {
      if (!verifyTotpCode(user.totp_secret_base32, input.totpCode)) {
        throw new UnauthorizedException('Invalid TOTP code.');
      }
    }

    const accessToken = await this.crypto.signAccessJwt({
      mode: 'PORTAL',
      sub: user.id,
      email: user.email,
      mfaEnabled: user.totp_enabled,
    });
    const refreshToken = await this.issueRefreshToken({
      userId: user.id,
      tenantId: null,
      sessionMode: 'PORTAL',
    });

    return {
      mode: 'PORTAL' as const,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
      },
      accessToken,
      refreshToken,
    };
  }

  async rotateRefreshToken(rawBody: unknown) {
    const parsed = RefreshTokenSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const tokenHash = sha256Hex(parsed.data.refreshToken);

    const recordRes = await this.db.pool.query<{
      id: string;
      family_id: string;
      user_id: string;
      tenant_id: string | null;
      session_mode: 'WORKSPACE' | 'PORTAL';
      replaced_by_hash: string | null;
      revoked_at: Date | null;
      expires_at: Date;
    }>('SELECT * FROM refresh_tokens WHERE token_hash = $1', [tokenHash]);

    const record = recordRes.rows[0];
    if (!record) {
      throw new UnauthorizedException('Unknown refresh token.');
    }

    // Reuse detection: if an already-rotated or revoked token is presented, revoke the entire token family!
    if (record.replaced_by_hash || record.revoked_at) {
      await this.db.pool.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
        [record.family_id],
      );
      throw new UnauthorizedException(
        'REFRESH_TOKEN_REUSE_DETECTED: Token family has been revoked.',
      );
    }

    if (record.expires_at.getTime() <= Date.now()) {
      throw new UnauthorizedException('Refresh token expired.');
    }

    const newRaw = generateOpaqueToken(32);
    const newHash = sha256Hex(newRaw);
    const newExpires = new Date(Date.now() + 7 * 86_400_000).toISOString();

    await this.db.pool.query(
      'UPDATE refresh_tokens SET replaced_by_hash = $1, revoked_at = now() WHERE id = $2',
      [newHash, record.id],
    );
    await this.db.pool.query(
      `INSERT INTO refresh_tokens (
        family_id, user_id, tenant_id, session_mode, token_hash, expires_at
      ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`,
      [
        record.family_id,
        record.user_id,
        record.tenant_id,
        record.session_mode,
        newHash,
        newExpires,
      ],
    );

    const userRes = await this.db.pool.query<{
      email: string;
      totp_enabled: boolean;
    }>('SELECT email, totp_enabled FROM users WHERE id = $1', [record.user_id]);
    const user = userRes.rows[0]!;

    if (record.session_mode === 'PORTAL') {
      const accessToken = await this.crypto.signAccessJwt({
        mode: 'PORTAL',
        sub: record.user_id,
        email: user.email,
        mfaEnabled: user.totp_enabled,
      });
      return { accessToken, refreshToken: newRaw };
    }

    const memberRes = await this.db.pool.query<{
      staff_role: WorkspaceClaims['staffRole'];
    }>(
      'SELECT staff_role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2 AND is_active = true',
      [record.tenant_id, record.user_id],
    );
    if (!memberRes.rows[0] || !record.tenant_id) {
      throw new ForbiddenException('Workspace membership inactive.');
    }

    const accessToken = await this.crypto.signAccessJwt({
      mode: 'WORKSPACE',
      sub: record.user_id,
      email: user.email,
      tenantId: record.tenant_id,
      staffRole: memberRes.rows[0].staff_role,
      mfaEnabled: user.totp_enabled,
    });
    return { accessToken, refreshToken: newRaw };
  }

  async issueStepUpToken(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = StepUpMfaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }

    const userRes = await this.db.pool.query<{
      totp_secret_base32: string | null;
      totp_enabled: boolean;
    }>('SELECT totp_secret_base32, totp_enabled FROM users WHERE id = $1', [
      actor.sub,
    ]);
    const user = userRes.rows[0];
    if (!user?.totp_secret_base32) {
      throw new ForbiddenException(
        'MFA_NOT_PROVISIONED: Account must configure TOTP MFA before executing high-assurance actions.',
      );
    }
    if (!verifyTotpCode(user.totp_secret_base32, parsed.data.totpCode)) {
      throw new UnauthorizedException('Invalid TOTP code for MFA step-up.');
    }

    const stepUpToken = await this.crypto.signStepUpToken({
      userId: actor.sub,
      tenantId: actor.tenantId,
      purpose: parsed.data.purpose,
    });

    await withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'STEP_UP_MFA_VERIFIED',
          entityType: 'user',
          entityId: actor.sub,
          payload: { purpose: parsed.data.purpose },
        });
      },
    );

    return {
      stepUpToken,
      purpose: parsed.data.purpose,
      expiresInSeconds: 300,
    };
  }

  async enableMfa(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = EnableMfaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const userRes = await this.db.pool.query<{
      totp_secret_base32: string | null;
    }>('SELECT totp_secret_base32 FROM users WHERE id = $1', [actor.sub]);
    const secret = userRes.rows[0]?.totp_secret_base32;
    if (!secret || !verifyTotpCode(secret, parsed.data.totpCode)) {
      throw new UnauthorizedException('Invalid TOTP verification code.');
    }
    await this.db.pool.query(
      'UPDATE users SET totp_enabled = true WHERE id = $1',
      [actor.sub],
    );
    return { mfaEnabled: true };
  }

  async inviteStaffMember(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = InviteStaffSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const email = input.email.toLowerCase().trim();
    const passwordHash = await hashPassword(input.password);
    const totpSecret = generateTotpSecret();

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const userRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, full_name, password_hash, totp_secret_base32, totp_enabled)
           VALUES ($1,$2,$3,$4,true)
           ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name
           RETURNING id`,
          [email, input.fullName, passwordHash, totpSecret],
        );
        const userId = userRes.rows[0]!.id;

        await client.query(
          `INSERT INTO tenant_members (tenant_id, user_id, staff_role)
           VALUES ($1,$2,$3)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET staff_role = EXCLUDED.staff_role, is_active = true`,
          [actor.tenantId, userId, input.staffRole],
        );

        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'STAFF_MEMBER_ADDED',
          entityType: 'tenant_member',
          entityId: userId,
          payload: { email, staffRole: input.staffRole },
        });

        return {
          userId,
          email,
          fullName: input.fullName,
          staffRole: input.staffRole,
          totpSecretBase32: totpSecret,
        };
      },
    );
  }

  async getTenantOverview(actor: WorkspaceClaims) {
    const tenantRes = await this.db.pool.query(
      'SELECT id, name, slug, tenant_type, jurisdiction, default_currency, require_mfa_step_up, created_at FROM tenants WHERE id = $1',
      [actor.tenantId],
    );
    const modRes = await this.db.pool.query<{ module: string; enabled_at: Date }>(
      'SELECT module, enabled_at FROM tenant_modules WHERE tenant_id = $1 ORDER BY module ASC',
      [actor.tenantId],
    );
    const staffRes = await this.db.pool.query(
      `SELECT u.id, u.email, u.full_name, tm.staff_role, tm.is_active
       FROM tenant_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.tenant_id = $1
       ORDER BY tm.created_at ASC`,
      [actor.tenantId],
    );
    return {
      tenant: tenantRes.rows[0],
      enabledModules: modRes.rows.map((m) => m.module),
      staffRoster: staffRes.rows,
    };
  }

  async enableTenantModule(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = EnableTenantModuleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        await client.query(
          `INSERT INTO tenant_modules (tenant_id, module, enabled_by_user_id)
           VALUES ($1,$2,$3)
           ON CONFLICT (tenant_id, module) DO NOTHING`,
          [actor.tenantId, parsed.data.module, actor.sub],
        );
        await this.audit.appendEvent(client, {
          tenantId: actor.tenantId,
          actorUserId: actor.sub,
          actorMode: 'WORKSPACE',
          action: 'MODULE_ENABLED',
          entityType: 'tenant_module',
          entityId: `${actor.tenantId}:${parsed.data.module}`,
          payload: { module: parsed.data.module },
        });
        const modRes = await client.query<{ module: string }>(
          'SELECT module FROM tenant_modules WHERE tenant_id = $1 ORDER BY module ASC',
          [actor.tenantId],
        );
        return { enabledModules: modRes.rows.map((r) => r.module) };
      },
    );
  }
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly db: DbService,
    private readonly audit: AuditLedgerService,
  ) {}

  @Public()
  @Post('register-tenant')
  registerTenant(@Body() body: unknown) {
    return this.auth.registerTenant(body);
  }

  @Public()
  @Post('login-workspace')
  loginWorkspace(@Body() body: unknown) {
    return this.auth.loginWorkspace(body);
  }

  @Public()
  @Post('login-portal')
  loginPortal(@Body() body: unknown) {
    return this.auth.loginPortal(body);
  }

  @Public()
  @Post('refresh')
  refresh(@Body() body: unknown) {
    return this.auth.rotateRefreshToken(body);
  }

  @Post('mfa/step-up')
  stepUp(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.auth.issueStepUpToken(user, body);
  }

  @Post('mfa/enable')
  enableMfa(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Body() body: unknown,
  ) {
    return this.auth.enableMfa(user, body);
  }

  @RequirePermissions('tenant:manage_security')
  @Post('staff/invite')
  inviteStaff(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Body() body: unknown,
  ) {
    return this.auth.inviteStaffMember(user, body);
  }

  @Get('tenant/overview')
  tenantOverview(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.auth.getTenantOverview(user);
  }

  @RequirePermissions('tenant:manage_modules')
  @Post('tenant/modules')
  enableModule(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Body() body: unknown,
  ) {
    return this.auth.enableTenantModule(user, body);
  }

  @RequirePermissions('audit:verify')
  @Get('security/audit-verify')
  async verifyAuditChain(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return withWorkspaceContext(
      this.db.pool,
      { tenantId: user.tenantId, userId: user.sub },
      async (client) => {
        const verification = await this.audit.verifyTenantChain(
          client,
          user.tenantId,
        );
        const recentRes = await client.query(
          `SELECT seq_no, prev_hash, entry_hash, action, entity_type, entity_id, actor_mode, evidence_sha256, occurred_at
           FROM audit_events
           WHERE tenant_id = $1
           ORDER BY seq_no DESC
           LIMIT 30`,
          [user.tenantId],
        );
        return {
          verification,
          recentEvents: recentRes.rows,
        };
      },
    );
  }
}

@Module({
  controllers: [AuthController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
