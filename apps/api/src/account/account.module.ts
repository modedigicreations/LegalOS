import {
  BadRequestException,
  Body,
  Controller,
  Injectable,
  Ip,
  Logger,
  Module,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { z } from 'zod';
import { generateOpaqueToken, hashPassword, sha256Hex, verifyTotpCodeWithStep } from '@legalos/crypto';
import { withSystemContext } from '@legalos/db';
import {
  AuditLedgerService,
  CryptoService,
  DbService,
  InfrastructureService,
  Public,
  RateLimiterService,
} from '../security/security.module.js';

const RESET_TTL_MS = 30 * 60_000;
const GENERIC_SENT =
  'If an account exists for that email, we have sent a link to reset its password. It expires in 30 minutes.';

const ForgotSchema = z.object({ email: z.string().trim().email().max(254) });
const TokenSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/) });
const ResetSchema = TokenSchema.extend({
  newPassword: z.string().min(12).max(128),
  totpCode: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
});

/** The web app's public address, for links in emails. */
export function publicWebUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.LEGALOS_PUBLIC_URL?.trim();
  const first = (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).find(Boolean);
  return (explicit || first || 'http://localhost:3200').replace(/\/+$/, '');
}

type ResetRow = {
  id: string;
  user_id: string;
  expires_at: Date;
  used_at: Date | null;
  email: string;
  totp_enabled: boolean;
  totp_secret_encrypted: string | null;
};

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger('PasswordReset');

  constructor(
    private readonly db: DbService,
    private readonly crypto: CryptoService,
    private readonly rateLimiter: RateLimiterService,
    private readonly audit: AuditLedgerService,
    private readonly infra: InfrastructureService,
  ) {}

  /**
   * Always answers the same way, whether or not the account exists, so the
   * form can't be used to find out who has an account.
   */
  async requestReset(rawBody: unknown, clientIp?: string) {
    const parsed = ForgotSchema.safeParse(rawBody);
    if (!parsed.success) throw new BadRequestException('Enter a valid email address.');
    const email = parsed.data.email.toLowerCase();
    this.rateLimiter.assertWithinLimit({ key: `pw-forgot:${email}`, maxRequests: 3, windowMs: 15 * 60_000 });
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({ key: `pw-forgot-ip:${clientIp}`, maxRequests: 20, windowMs: 15 * 60_000 });
    }
    if (!this.infra.notifications.isConfigured('EMAIL')) {
      this.logger.warn('Password reset requested but no email provider is configured (RESEND_API_KEY / EMAIL_FROM).');
      return { message: GENERIC_SENT };
    }

    const userRes = await this.db.pool.query<{ id: string; full_name: string }>(
      'SELECT id, full_name FROM users WHERE email = $1',
      [email],
    );
    const user = userRes.rows[0];
    if (!user) return { message: GENERIC_SENT };

    const raw = generateOpaqueToken(32);
    const client = await this.db.pool.connect();
    let resetId: string;
    try {
      await client.query('BEGIN');
      // Only the newest link works.
      await client.query(
        'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
        [user.id],
      );
      const ins = await client.query<{ id: string }>(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip)
         VALUES ($1, $2, $3::timestamptz, $4) RETURNING id`,
        [user.id, sha256Hex(raw), new Date(Date.now() + RESET_TTL_MS).toISOString(), clientIp ?? null],
      );
      resetId = ins.rows[0]!.id;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    const link = `${publicWebUrl()}/reset-password#token=${raw}`;
    const firstName = user.full_name.trim().split(/\s+/)[0] || 'there';
    try {
      await this.infra.notifications.dispatch({
        channel: 'EMAIL',
        to: email,
        subject: 'Reset your LegalOS password',
        body: [
          `Hi ${firstName},`,
          'We received a request to reset the password for your LegalOS account. Use the link below within 30 minutes. It works once.',
          link,
          'If your account uses an authenticator app, you will also need a code from it.',
          "If you didn't ask for this, you can ignore this email: your password stays the same.",
        ].join('\n\n'),
        idempotencyKey: `pw-reset-${resetId}`,
      });
    } catch (err) {
      // Same answer either way; the failure is for the operator.
      this.logger.error(`Password reset email failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { message: GENERIC_SENT };
  }

  private async loadToken(token: string): Promise<ResetRow | null> {
    const res = await this.db.pool.query<ResetRow>(
      `SELECT r.id, r.user_id, r.expires_at, r.used_at, u.email, u.totp_enabled, u.totp_secret_encrypted
         FROM password_reset_tokens r JOIN users u ON u.id = r.user_id
        WHERE r.token_hash = $1`,
      [sha256Hex(token)],
    );
    const row = res.rows[0];
    if (!row || row.used_at || row.expires_at.getTime() <= Date.now()) return null;
    return row;
  }

  /** Lets the reset page say up front whether the link still works and whether a code is needed. */
  async checkToken(rawBody: unknown, clientIp?: string) {
    const parsed = TokenSchema.safeParse(rawBody);
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({ key: `pw-reset-ip:${clientIp}`, maxRequests: 30, windowMs: 15 * 60_000 });
    }
    if (!parsed.success) return { valid: false, mfaRequired: false };
    const row = await this.loadToken(parsed.data.token);
    if (!row) return { valid: false, mfaRequired: false };
    return { valid: true, mfaRequired: Boolean(row.totp_enabled && row.totp_secret_encrypted) };
  }

  async resetPassword(rawBody: unknown, clientIp?: string) {
    const parsed = ResetSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException('Choose a password of 12 to 128 characters.');
    }
    if (clientIp) {
      this.rateLimiter.assertWithinLimit({ key: `pw-reset-ip:${clientIp}`, maxRequests: 30, windowMs: 15 * 60_000 });
    }
    const row = await this.loadToken(parsed.data.token);
    if (!row) throw new UnauthorizedException('RESET_LINK_INVALID: This reset link has expired or was already used. Ask for a new one.');
    this.rateLimiter.assertWithinLimit({ key: `pw-reset:${row.user_id}`, maxRequests: 5, windowMs: 15 * 60_000 });

    // A reset link alone must not get past two-step sign-in.
    let totpStep: number | null = null;
    if (row.totp_enabled && row.totp_secret_encrypted) {
      if (!parsed.data.totpCode) {
        throw new UnauthorizedException('MFA_TOTP_REQUIRED: Enter the 6-digit code from your authenticator app.');
      }
      const secret = this.crypto.decryptUserTotpSecret(row.user_id, row.totp_secret_encrypted);
      const check = verifyTotpCodeWithStep(secret, parsed.data.totpCode);
      if (!check.valid || check.matchedStep === null) {
        throw new UnauthorizedException('MFA_TOTP_INVALID: That authenticator code is not right.');
      }
      totpStep = check.matchedStep;
    }

    const newHash = await hashPassword(parsed.data.newPassword);
    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');
      // Single use, even under concurrent submits.
      const used = await client.query(
        'UPDATE password_reset_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL AND expires_at > now()',
        [row.id],
      );
      if (used.rowCount !== 1) {
        throw new UnauthorizedException('RESET_LINK_INVALID: This reset link has expired or was already used. Ask for a new one.');
      }
      if (totpStep !== null) {
        const burned = await client.query(
          `UPDATE users SET last_login_totp_step = $1
            WHERE id = $2 AND (last_login_totp_step IS NULL OR last_login_totp_step < $1)`,
          [totpStep, row.user_id],
        );
        if (burned.rowCount !== 1) {
          throw new UnauthorizedException('MFA_TOTP_REPLAY_BLOCKED: That code was already used. Wait for the next one.');
        }
      }
      await client.query(
        `UPDATE users SET password_hash = $1, password_changed_at = now(), must_change_password = false WHERE id = $2`,
        [newHash, row.user_id],
      );
      await client.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [row.user_id]);
      await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [row.user_id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Record it in each workspace the person works in.
    const tenants = await this.db.pool.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM tenant_members WHERE user_id = $1 AND is_active = true',
      [row.user_id],
    );
    for (const t of tenants.rows) {
      await withSystemContext(this.db.pool, t.tenant_id, async (c) => {
        await this.audit.appendEvent(c, {
          tenantId: t.tenant_id,
          actorUserId: row.user_id,
          actorMode: 'SYSTEM',
          action: 'PASSWORD_RESET_BY_EMAIL',
          entityType: 'user',
          entityId: row.user_id,
          payload: { mfaVerified: totpStep !== null },
        });
      }).catch((err) => this.logger.error(`Audit of password reset failed: ${err instanceof Error ? err.message : err}`));
    }

    if (this.infra.notifications.isConfigured('EMAIL')) {
      this.infra.notifications
        .dispatch({
          channel: 'EMAIL',
          to: row.email,
          subject: 'Your LegalOS password was changed',
          body: [
            'The password for your LegalOS account was just reset, and every device was signed out.',
            "If this wasn't you, contact your firm's administrator or legal@modedigitalcreations.ng straight away.",
          ].join('\n\n'),
          idempotencyKey: `pw-reset-done-${row.id}`,
        })
        .catch((err) => this.logger.error(`Password-changed email failed: ${err instanceof Error ? err.message : err}`));
    }
    return { reset: true };
  }
}

@Controller('api/v1/auth/password')
export class PasswordResetController {
  constructor(private readonly reset: PasswordResetService) {}

  @Public()
  @Post('forgot')
  forgot(@Body() body: unknown, @Ip() ip: string) {
    return this.reset.requestReset(body, ip);
  }

  @Public()
  @Post('reset/check')
  check(@Body() body: unknown, @Ip() ip: string) {
    return this.reset.checkToken(body, ip);
  }

  @Public()
  @Post('reset')
  resetPassword(@Body() body: unknown, @Ip() ip: string) {
    return this.reset.resetPassword(body, ip);
  }
}

@Module({
  controllers: [PasswordResetController],
  providers: [PasswordResetService],
})
export class AccountModule {}
