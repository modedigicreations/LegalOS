import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Ip,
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
  DUMMY_PASSWORD_HASH,
  buildOtpAuthUri,
  generateOpaqueToken,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  verifyPassword,
  verifyTotpCodeWithStep,
} from '@legalos/crypto';
import { withBootstrapContext, withWorkspaceContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  CurrentPortalUser,
  CurrentWorkspaceUser,
  DbService,
  PortalOnly,
  Public,
  RateLimiterService,
  RequirePermissions,
  type PlatformClaims,
  type PortalClaims,
  type WorkspaceClaims,
} from '../security/security.module.js';

const ChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: z.string().min(12).max(128),
  })
  .refine((v) => v.currentPassword !== v.newPassword, {
    message: 'New password must differ from the current password.',
    path: ['newPassword'],
  });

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
    private readonly rateLimiter: RateLimiterService,
    private readonly audit: AuditLedgerService,
  ) {}

  private async issueRefreshToken(params: {
    userId: string;
    tenantId: string | null;
    sessionMode: 'WORKSPACE' | 'PORTAL' | 'PLATFORM';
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

  private async verifyAndConsumeLoginTotp(params: {
    userId: string;
    totpSecretEncrypted: string;
    lastLoginTotpStep: string | null;
    totpCode: string | undefined;
  }): Promise<void> {
    if (!params.totpCode) {
      throw new UnauthorizedException(
        'MFA_TOTP_REQUIRED: Valid 6-digit authenticator code is required.',
      );
    }
    const secretBase32 = this.crypto.decryptUserTotpSecret(
      params.userId,
      params.totpSecretEncrypted,
    );
    const check = verifyTotpCodeWithStep(secretBase32, params.totpCode);
    if (!check.valid || check.matchedStep === null) {
      throw new UnauthorizedException(
        'MFA_TOTP_INVALID: Invalid 6-digit authenticator code.',
      );
    }
    // Compare-and-set so two concurrent requests cannot both spend one code.
    const consumed = await this.db.pool.query(
      `UPDATE users SET last_login_totp_step = $1
        WHERE id = $2 AND (last_login_totp_step IS NULL OR last_login_totp_step < $1)`,
      [check.matchedStep, params.userId],
    );
    if (consumed.rowCount !== 1) {
      throw new UnauthorizedException(
        'MFA_TOTP_REPLAY_BLOCKED: Authenticator code was already used in this time window.',
      );
    }
  }

  /** Verifies a step-up TOTP and burns its time step (separate counter from login). */
  async verifyAndConsumeStepUpTotp(
    userId: string,
    totpSecretEncrypted: string,
    totpCode: string,
  ): Promise<void> {
    const secretBase32 = this.crypto.decryptUserTotpSecret(userId, totpSecretEncrypted);
    const check = verifyTotpCodeWithStep(secretBase32, totpCode);
    if (!check.valid || check.matchedStep === null) {
      throw new UnauthorizedException('Invalid TOTP code for MFA step-up.');
    }
    const consumed = await this.db.pool.query(
      `UPDATE users SET last_stepup_totp_step = $1
        WHERE id = $2 AND (last_stepup_totp_step IS NULL OR last_stepup_totp_step < $1)`,
      [check.matchedStep, userId],
    );
    if (consumed.rowCount !== 1) {
      throw new UnauthorizedException(
        'MFA_TOTP_REPLAY_BLOCKED: Authenticator code was already used for step-up in this time window.',
      );
    }
  }

  async registerTenant(rawBody: unknown) {
    const parsed = RegisterTenantSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.adminEmail.toLowerCase().trim();

    this.rateLimiter.assertWithinLimit({
      key: `register:${normalizedEmail}`,
      maxRequests: 10,
      windowMs: 60_000,
    });

    const tenantId = randomUUID();
    const userId = randomUUID();
    const wrappedDek = this.crypto.createTenantWrappedDek(tenantId);
    const passwordHash = await hashPassword(input.adminPassword);
    const totpSecret = generateTotpSecret();
    const encryptedTotp = this.crypto.encryptUserTotpSecret(userId, totpSecret);
    const slug = `${input.tenantName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)}-${tenantId.slice(0, 8)}`;

    await withBootstrapContext(this.db.pool, tenantId, async (client) => {
      const existing = await client.query<{ id: string }>(
        'SELECT id FROM users WHERE email = $1',
        [normalizedEmail],
      );
      if (existing.rows.length > 0) {
        throw new ConflictException('Email is already registered.');
      }

      await client.query(
        `INSERT INTO users (id, email, full_name, password_hash, totp_secret_encrypted, totp_enabled)
         VALUES ($1,$2,$3,$4,$5,true)`,
        [
          userId,
          normalizedEmail,
          input.adminFullName,
          passwordHash,
          encryptedTotp,
        ],
      );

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
    });

    const accessToken = await this.crypto.signAccessJwt({
      mode: 'WORKSPACE',
      sub: userId,
      email: normalizedEmail,
      tenantId,
      staffRole: 'MANAGING_PARTNER',
      mfaEnabled: true,
    });
    const refreshToken = await this.issueRefreshToken({
      userId,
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
        id: userId,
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

  async loginWorkspace(rawBody: unknown, clientIp?: string) {
    const parsed = LoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.email.toLowerCase().trim();

    this.rateLimiter.assertWithinLimit({
      key: `login-workspace:${normalizedEmail}`,
      maxRequests: 12,
      windowMs: 60_000,
    });
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({
        key: `login-ip:${clientIp}`,
        maxRequests: 60,
        windowMs: 60_000,
      });
    }

    const userRes = await this.db.pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      totp_secret_encrypted: string | null;
      totp_enabled: boolean;
      last_login_totp_step: string | null;
    }>('SELECT * FROM users WHERE email = $1', [normalizedEmail]);

    const user = userRes.rows[0];
    // Always run scrypt even when user does not exist to prevent timing-based email enumeration
    const passwordValid = await verifyPassword(
      input.password,
      user?.password_hash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !passwordValid) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    if (user.totp_enabled && user.totp_secret_encrypted) {
      await this.verifyAndConsumeLoginTotp({
        userId: user.id,
        totpSecretEncrypted: user.totp_secret_encrypted,
        lastLoginTotpStep: user.last_login_totp_step,
        totpCode: input.totpCode,
      });
    }

    const memberRes = await this.db.pool.query<{
      tenant_id: string;
      staff_role: WorkspaceClaims['staffRole'];
      tenant_name: string;
      tenant_type: string;
      suspended: boolean;
    }>(
      `SELECT tm.tenant_id, tm.staff_role, t.name AS tenant_name, t.tenant_type,
              t.suspended_at IS NOT NULL AS suspended
       FROM tenant_members tm
       JOIN tenants t ON t.id = tm.tenant_id
       WHERE tm.user_id = $1 AND tm.is_active = true
         AND ($2::uuid IS NULL OR tm.tenant_id = $2::uuid)
       ORDER BY (t.suspended_at IS NOT NULL), tm.created_at ASC`,
      [user.id, input.tenantId ?? null],
    );

    const membership = memberRes.rows[0];
    if (!membership) {
      throw new ForbiddenException(
        'No active workspace membership found for this account.',
      );
    }
    if (membership.suspended) {
      throw new ForbiddenException(
        'WORKSPACE_SUSPENDED: This workspace has been suspended. Contact LegalOS support.',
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

  async loginPortal(rawBody: unknown, clientIp?: string) {
    const parsed = LoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.email.toLowerCase().trim();

    this.rateLimiter.assertWithinLimit({
      key: `login-portal:${normalizedEmail}`,
      maxRequests: 12,
      windowMs: 60_000,
    });
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({
        key: `login-ip:${clientIp}`,
        maxRequests: 60,
        windowMs: 60_000,
      });
    }

    const userRes = await this.db.pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      totp_secret_encrypted: string | null;
      totp_enabled: boolean;
      last_login_totp_step: string | null;
    }>('SELECT * FROM users WHERE email = $1', [normalizedEmail]);

    const user = userRes.rows[0];
    const passwordValid = await verifyPassword(
      input.password,
      user?.password_hash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !passwordValid) {
      throw new UnauthorizedException('Invalid portal credentials.');
    }

    // Security fix: MFA MUST NEVER be skippable by omitting totpCode when totp_enabled is true!
    if (user.totp_enabled && user.totp_secret_encrypted) {
      await this.verifyAndConsumeLoginTotp({
        userId: user.id,
        totpSecretEncrypted: user.totp_secret_encrypted,
        lastLoginTotpStep: user.last_login_totp_step,
        totpCode: input.totpCode,
      });
    }

    // Security fix: only accounts holding at least one active portal party membership may authenticate into Portal
    const partyCheck = await this.db.pool.query<{ active: boolean }>(
      'SELECT has_active_portal_membership($1) AS active',
      [user.id],
    );
    if (!partyCheck.rows[0]?.active) {
      throw new ForbiddenException(
        'No active Client Portal party invitations exist for this account.',
      );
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

  /**
   * Platform administrator sign-in. Separate from workspace sign-in so a
   * platform session never carries a tenant and can't reach matter data.
   */
  async loginPlatform(rawBody: unknown, clientIp?: string) {
    const parsed = LoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const input = parsed.data;
    const normalizedEmail = input.email.toLowerCase().trim();
    this.rateLimiter.assertWithinLimit({
      key: `login-platform:${normalizedEmail}`,
      maxRequests: 8,
      windowMs: 60_000,
    });
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({
        key: `login-ip:${clientIp}`,
        maxRequests: 60,
        windowMs: 60_000,
      });
    }
    const userRes = await this.db.pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      totp_secret_encrypted: string | null;
      totp_enabled: boolean;
      last_login_totp_step: string | null;
      is_platform_admin: boolean;
      must_change_password: boolean;
    }>('SELECT * FROM users WHERE email = $1', [normalizedEmail]);
    const user = userRes.rows[0];
    const passwordValid = await verifyPassword(
      input.password,
      user?.password_hash ?? DUMMY_PASSWORD_HASH,
    );
    if (!user || !passwordValid || !user.is_platform_admin) {
      throw new UnauthorizedException('Invalid credentials.');
    }
    if (user.totp_enabled && user.totp_secret_encrypted) {
      await this.verifyAndConsumeLoginTotp({
        userId: user.id,
        totpSecretEncrypted: user.totp_secret_encrypted,
        lastLoginTotpStep: user.last_login_totp_step,
        totpCode: input.totpCode,
      });
    }
    const accessToken = await this.crypto.signAccessJwt({
      mode: 'PLATFORM',
      sub: user.id,
      email: user.email,
      mfaEnabled: user.totp_enabled,
    });
    const refreshToken = await this.issueRefreshToken({
      userId: user.id,
      tenantId: null,
      sessionMode: 'PLATFORM',
    });
    return {
      mode: 'PLATFORM' as const,
      user: { id: user.id, email: user.email, fullName: user.full_name },
      mustChangePassword: user.must_change_password,
      accessToken,
      refreshToken,
    };
  }

  /** Workspaces the signed-in staff member can switch to. */
  async listMyWorkspaces(actor: WorkspaceClaims) {
    const res = await this.db.pool.query<{
      tenant_id: string;
      name: string;
      tenant_type: string;
      staff_role: string;
      suspended: boolean;
    }>(
      `SELECT tm.tenant_id, t.name, t.tenant_type, tm.staff_role, t.suspended_at IS NOT NULL AS suspended
         FROM tenant_members tm JOIN tenants t ON t.id = tm.tenant_id
        WHERE tm.user_id = $1 AND tm.is_active = true
        ORDER BY t.name ASC`,
      [actor.sub],
    );
    return {
      currentTenantId: actor.tenantId,
      workspaces: res.rows.map((r) => ({
        id: r.tenant_id,
        name: r.name,
        tenantType: r.tenant_type,
        staffRole: r.staff_role,
        suspended: r.suspended,
      })),
    };
  }

  /**
   * Moves a signed-in staff member to another workspace they belong to. They
   * already proved who they are (password + TOTP), so no re-entry is needed;
   * the caller revokes the old session's refresh token.
   */
  async switchWorkspace(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = z.object({ tenantId: z.string().uuid() }).safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const res = await this.db.pool.query<{
      staff_role: WorkspaceClaims['staffRole'];
      name: string;
      tenant_type: string;
      suspended: boolean;
      email: string;
      full_name: string;
      totp_enabled: boolean;
    }>(
      `SELECT tm.staff_role, t.name, t.tenant_type, t.suspended_at IS NOT NULL AS suspended,
              u.email, u.full_name, u.totp_enabled
         FROM tenant_members tm
         JOIN tenants t ON t.id = tm.tenant_id
         JOIN users u ON u.id = tm.user_id
        WHERE tm.user_id = $1 AND tm.tenant_id = $2 AND tm.is_active = true`,
      [actor.sub, parsed.data.tenantId],
    );
    const m = res.rows[0];
    if (!m) throw new ForbiddenException('You are not an active member of that workspace.');
    if (m.suspended) {
      throw new ForbiddenException(
        'WORKSPACE_SUSPENDED: This workspace has been suspended. Contact LegalOS support.',
      );
    }
    const accessToken = await this.crypto.signAccessJwt({
      mode: 'WORKSPACE',
      sub: actor.sub,
      email: m.email,
      tenantId: parsed.data.tenantId,
      staffRole: m.staff_role,
      mfaEnabled: m.totp_enabled,
    });
    const refreshToken = await this.issueRefreshToken({
      userId: actor.sub,
      tenantId: parsed.data.tenantId,
      sessionMode: 'WORKSPACE',
    });
    return {
      mode: 'WORKSPACE' as const,
      user: { id: actor.sub, email: m.email, fullName: m.full_name, staffRole: m.staff_role },
      tenant: { id: parsed.data.tenantId, name: m.name, tenantType: m.tenant_type },
      accessToken,
      refreshToken,
    };
  }

  /**
   * Signs a session out: revokes the presented refresh token's whole family so
   * neither it nor any token rotated from it can mint access tokens again.
   * Unknown tokens are ignored so the call never reveals whether one existed.
   */
  async revokeRefreshTokenFamily(rawBody: unknown) {
    const parsed = RefreshTokenSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    await this.db.pool.query(
      `UPDATE refresh_tokens SET revoked_at = now()
        WHERE revoked_at IS NULL
          AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
      [sha256Hex(parsed.data.refreshToken)],
    );
    return { signedOut: true };
  }

  async rotateRefreshToken(rawBody: unknown) {
    const parsed = RefreshTokenSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    const tokenHash = sha256Hex(parsed.data.refreshToken);

    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');

      // Row-level FOR UPDATE lock prevents concurrent refresh race conditions (TOCTOU)
      const recordRes = await client.query<{
        id: string;
        family_id: string;
        user_id: string;
        tenant_id: string | null;
        session_mode: 'WORKSPACE' | 'PORTAL' | 'PLATFORM';
        replaced_by_hash: string | null;
        revoked_at: Date | null;
        expires_at: Date;
      }>('SELECT * FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE', [
        tokenHash,
      ]);

      const record = recordRes.rows[0];
      if (!record) {
        await client.query('ROLLBACK');
        throw new UnauthorizedException('Unknown refresh token.');
      }

      // Reuse detection: if an already-rotated or revoked token is presented, revoke the entire token family and COMMIT!
      if (record.replaced_by_hash || record.revoked_at) {
        await client.query(
          'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
          [record.family_id],
        );
        await client.query('COMMIT');
        throw new UnauthorizedException(
          'REFRESH_TOKEN_REUSE_DETECTED: Token family has been revoked.',
        );
      }

      if (record.expires_at.getTime() <= Date.now()) {
        await client.query('ROLLBACK');
        throw new UnauthorizedException('Refresh token expired.');
      }

      const newRaw = generateOpaqueToken(32);
      const newHash = sha256Hex(newRaw);
      const newExpires = new Date(Date.now() + 7 * 86_400_000).toISOString();

      await client.query(
        'UPDATE refresh_tokens SET replaced_by_hash = $1, revoked_at = now() WHERE id = $2',
        [newHash, record.id],
      );
      await client.query(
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

      const userRes = await client.query<{
        email: string;
        totp_enabled: boolean;
      }>('SELECT email, totp_enabled FROM users WHERE id = $1', [
        record.user_id,
      ]);
      const user = userRes.rows[0]!;

      if (record.session_mode === 'PORTAL') {
        const portalActive = await client.query<{ active: boolean }>(
          'SELECT has_active_portal_membership($1) AS active',
          [record.user_id],
        );
        if (!portalActive.rows[0]?.active) {
          await client.query('ROLLBACK');
          throw new ForbiddenException('Portal access revoked.');
        }

        await client.query('COMMIT');
        const accessToken = await this.crypto.signAccessJwt({
          mode: 'PORTAL',
          sub: record.user_id,
          email: user.email,
          mfaEnabled: user.totp_enabled,
        });
        return { accessToken, refreshToken: newRaw };
      }

      if (record.session_mode === 'PLATFORM') {
        const adminRes = await client.query<{ is_platform_admin: boolean }>(
          'SELECT is_platform_admin FROM users WHERE id = $1',
          [record.user_id],
        );
        if (!adminRes.rows[0]?.is_platform_admin) {
          await client.query('ROLLBACK');
          throw new ForbiddenException('Platform access revoked.');
        }
        await client.query('COMMIT');
        const accessToken = await this.crypto.signAccessJwt({
          mode: 'PLATFORM',
          sub: record.user_id,
          email: user.email,
          mfaEnabled: user.totp_enabled,
        });
        return { accessToken, refreshToken: newRaw };
      }

      const memberRes = await client.query<{
        staff_role: WorkspaceClaims['staffRole'];
      }>(
        `SELECT tm.staff_role FROM tenant_members tm JOIN tenants t ON t.id = tm.tenant_id
          WHERE tm.tenant_id = $1 AND tm.user_id = $2 AND tm.is_active = true
            AND t.suspended_at IS NULL`,
        [record.tenant_id, record.user_id],
      );
      if (!memberRes.rows[0] || !record.tenant_id) {
        await client.query('ROLLBACK');
        throw new ForbiddenException('Workspace membership inactive.');
      }

      await client.query('COMMIT');
      const accessToken = await this.crypto.signAccessJwt({
        mode: 'WORKSPACE',
        sub: record.user_id,
        email: user.email,
        tenantId: record.tenant_id,
        staffRole: memberRes.rows[0].staff_role,
        mfaEnabled: user.totp_enabled,
      });
      return { accessToken, refreshToken: newRaw };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async issueStepUpToken(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = StepUpMfaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }

    this.rateLimiter.assertWithinLimit({
      key: `stepup:${actor.sub}`,
      maxRequests: 20,
      windowMs: 60_000,
    });

    const userRes = await this.db.pool.query<{
      totp_secret_encrypted: string | null;
      totp_enabled: boolean;
    }>('SELECT totp_secret_encrypted, totp_enabled FROM users WHERE id = $1', [
      actor.sub,
    ]);
    const user = userRes.rows[0];
    if (!user?.totp_secret_encrypted || !user.totp_enabled) {
      throw new ForbiddenException(
        'MFA_NOT_PROVISIONED: Account must configure and enable TOTP MFA before executing high-assurance actions.',
      );
    }

    await this.verifyAndConsumeStepUpTotp(
      actor.sub,
      user.totp_secret_encrypted,
      parsed.data.totpCode,
    );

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
      singleUse: true,
      expiresInSeconds: 300,
    };
  }

  /**
   * The signed-in person's own authenticator key and setup link, so they can
   * scan a QR code. Only while two-step sign-in is still off: once it is on,
   * the key is never shown again.
   */
  async mfaSetup(actor: WorkspaceClaims) {
    this.rateLimiter.assertWithinLimit({ key: `mfa-setup:${actor.sub}`, maxRequests: 10, windowMs: 60_000 });
    const r = await this.db.pool.query<{ email: string; totp_secret_encrypted: string | null; totp_enabled: boolean }>(
      'SELECT email, totp_secret_encrypted, totp_enabled FROM users WHERE id = $1',
      [actor.sub],
    );
    const u = r.rows[0];
    if (!u?.totp_secret_encrypted) throw new BadRequestException('No TOTP secret provisioned.');
    if (u.totp_enabled) throw new ConflictException('Two-step sign-in is already on.');
    const secret = this.crypto.decryptUserTotpSecret(actor.sub, u.totp_secret_encrypted);
    return { totpSecretBase32: secret, otpAuthUri: buildOtpAuthUri({ secretBase32: secret, accountEmail: u.email }) };
  }

  async enableMfa(actor: WorkspaceClaims, rawBody: unknown) {
    const parsed = EnableMfaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    this.rateLimiter.assertWithinLimit({
      key: `mfa-enable:${actor.sub}`,
      maxRequests: 10,
      windowMs: 60_000,
    });
    const userRes = await this.db.pool.query<{
      totp_secret_encrypted: string | null;
    }>('SELECT totp_secret_encrypted FROM users WHERE id = $1', [actor.sub]);
    const enc = userRes.rows[0]?.totp_secret_encrypted;
    if (!enc) {
      throw new BadRequestException('No TOTP secret provisioned.');
    }
    await this.verifyAndConsumeStepUpTotp(actor.sub, enc, parsed.data.totpCode);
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

    return withWorkspaceContext(
      this.db.pool,
      { tenantId: actor.tenantId, userId: actor.sub },
      async (client) => {
        const existingUser = await client.query<{ id: string; full_name: string }>(
          'SELECT id, full_name FROM users WHERE email = $1',
          [email],
        );

        let userId: string;
        let provisionedTotpSecret: string | null = null;
        let existingAccountLinked = false;

        if (existingUser.rows[0]) {
          userId = existingUser.rows[0].id;
          existingAccountLinked = true;
        } else {
          userId = randomUUID();
          const passwordHash = await hashPassword(input.password);
          provisionedTotpSecret = generateTotpSecret();
          const encryptedTotp = this.crypto.encryptUserTotpSecret(
            userId,
            provisionedTotpSecret,
          );
          await client.query(
            `INSERT INTO users (id, email, full_name, password_hash, totp_secret_encrypted, totp_enabled)
             VALUES ($1,$2,$3,$4,$5,true)`,
            [userId, email, input.fullName, passwordHash, encryptedTotp],
          );
        }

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
          payload: { email, staffRole: input.staffRole, existingAccountLinked },
        });

        return {
          userId,
          email,
          fullName: input.fullName,
          staffRole: input.staffRole,
          existingAccountLinked,
          totpSecretBase32: provisionedTotpSecret,
          otpAuthUri: provisionedTotpSecret ? buildOtpAuthUri({ secretBase32: provisionedTotpSecret, accountEmail: email }) : null,
        };
      },
    );
  }

  /**
   * Self-service password change for staff and portal users. Kills every
   * refresh token and every access token issued before now.
   */
  async changePassword(
    actor: WorkspaceClaims | PortalClaims | PlatformClaims,
    rawBody: unknown,
  ): Promise<{ changed: true; reauthenticate: true }> {
    const parsed = ChangePasswordSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }
    this.rateLimiter.assertWithinLimit({
      key: `password-change:${actor.sub}`,
      maxRequests: 5,
      windowMs: 15 * 60_000,
    });
    const userRes = await this.db.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [actor.sub],
    );
    const current = userRes.rows[0];
    const ok = await verifyPassword(
      parsed.data.currentPassword,
      current?.password_hash ?? DUMMY_PASSWORD_HASH,
    );
    if (!current || !ok) {
      throw new UnauthorizedException('Current password is incorrect.');
    }
    const newHash = await hashPassword(parsed.data.newPassword);
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE users SET password_hash = $1, password_changed_at = now(), must_change_password = false WHERE id = $2',
        [newHash, actor.sub],
      );
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [actor.sub],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    if (actor.mode === 'WORKSPACE') {
      await withWorkspaceContext(
        this.db.pool,
        { tenantId: actor.tenantId, userId: actor.sub },
        async (c) => {
          await this.audit.appendEvent(c, {
            tenantId: actor.tenantId,
            actorUserId: actor.sub,
            actorMode: 'WORKSPACE',
            action: 'PASSWORD_CHANGED',
            entityType: 'user',
            entityId: actor.sub,
            payload: {},
          });
        },
      );
    }
    return { changed: true, reauthenticate: true };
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
  loginWorkspace(@Body() body: unknown, @Ip() ip: string) {
    return this.auth.loginWorkspace(body, ip);
  }

  @Public()
  @Post('login-platform')
  loginPlatform(@Body() body: unknown, @Ip() ip: string) {
    return this.auth.loginPlatform(body, ip);
  }

  @Get('workspaces')
  myWorkspaces(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.auth.listMyWorkspaces(user);
  }

  @Post('switch-workspace')
  switchWorkspace(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.auth.switchWorkspace(user, body);
  }

  @Public()
  @Post('login-portal')
  loginPortal(@Body() body: unknown, @Ip() ip: string) {
    return this.auth.loginPortal(body, ip);
  }

  @Post('password/change')
  changeWorkspacePassword(
    @CurrentWorkspaceUser() user: WorkspaceClaims,
    @Body() body: unknown,
  ) {
    return this.auth.changePassword(user, body);
  }

  @PortalOnly()
  @Post('portal/password/change')
  changePortalPassword(
    @CurrentPortalUser() user: PortalClaims,
    @Body() body: unknown,
  ) {
    return this.auth.changePassword(user, body);
  }

  @Public()
  @Post('refresh')
  refresh(@Body() body: unknown) {
    return this.auth.rotateRefreshToken(body);
  }

  @Public()
  @Post('logout')
  logout(@Body() body: unknown) {
    return this.auth.revokeRefreshTokenFamily(body);
  }

  @Post('mfa/step-up')
  stepUp(@CurrentWorkspaceUser() user: WorkspaceClaims, @Body() body: unknown) {
    return this.auth.issueStepUpToken(user, body);
  }

  @Get('mfa/setup')
  mfaSetup(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.auth.mfaSetup(user);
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
