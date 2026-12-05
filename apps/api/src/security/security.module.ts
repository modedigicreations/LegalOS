import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Global,
  HttpException,
  HttpStatus,
  Injectable,
  Module,
  OnModuleDestroy,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { SignJWT, jwtVerify } from 'jose';
import type { Pool, PoolClient } from 'pg';
import {
  DeterministicZeroRetentionAiAnalyzer,
  LocalWormVaultStorage,
  PluggableNotificationDispatcher,
} from '@legalos/adapters';
import {
  hasStaffPermission,
  requiresMfaStepUp,
  type Permission,
  type StaffRole,
} from '@legalos/contracts';
import {
  GENESIS_AUDIT_HASH,
  canonicalizeJson,
  computeAuditEntryHash,
  decryptRootSecret,
  decryptSensitiveField,
  encryptRootSecret,
  encryptSensitiveField,
  generateWrappedTenantDek,
  unwrapTenantDek,
  verifyAuditHashChain,
  type AuditChainVerificationResult,
  type PersistedAuditChainEntry,
} from '@legalos/crypto';
import { createPgPool } from '@legalos/db';

// ============================================================================
// 1. CLAIMS & DECORATORS
// ============================================================================

export interface WorkspaceClaims {
  mode: 'WORKSPACE';
  sub: string;
  email: string;
  tenantId: string;
  staffRole: StaffRole;
  mfaEnabled: boolean;
}

export interface PortalClaims {
  mode: 'PORTAL';
  sub: string;
  email: string;
  mfaEnabled: boolean;
}

export type LegalOsAuthClaims = WorkspaceClaims | PortalClaims;

export const IS_PUBLIC_KEY = 'legalos:public';
export const IS_PORTAL_KEY = 'legalos:portal';
export const REQUIRED_PERMS_KEY = 'legalos:perms';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
export const PortalOnly = () => SetMetadata(IS_PORTAL_KEY, true);
export const RequirePermissions = (...perms: Permission[]) =>
  SetMetadata(REQUIRED_PERMS_KEY, perms);

export const CurrentWorkspaceUser = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): WorkspaceClaims => {
    const req = ctx
      .switchToHttp()
      .getRequest<{ user?: LegalOsAuthClaims }>();
    if (!req.user || req.user.mode !== 'WORKSPACE') {
      throw new UnauthorizedException('Workspace session required.');
    }
    return req.user;
  },
);

export const CurrentPortalUser = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): PortalClaims => {
    const req = ctx
      .switchToHttp()
      .getRequest<{ user?: LegalOsAuthClaims }>();
    if (!req.user || req.user.mode !== 'PORTAL') {
      throw new UnauthorizedException('Unified Client Portal session required.');
    }
    return req.user;
  },
);

// ============================================================================
// 2. DATABASE & INFRASTRUCTURE SERVICES
// ============================================================================

@Injectable()
export class DbService implements OnModuleDestroy {
  public readonly pool: Pool;

  constructor() {
    const url =
      process.env.DATABASE_URL ??
      'postgresql://legalos_app:legalos_dev_password@localhost:5439/legalos';
    this.pool = createPgPool(url);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

@Injectable()
export class InfrastructureService {
  public readonly vault: LocalWormVaultStorage;
  public readonly aiAnalyzer: DeterministicZeroRetentionAiAnalyzer;
  public readonly notifications: PluggableNotificationDispatcher;

  constructor() {
    const vaultRoot =
      process.env.VAULT_LOCAL_ROOT ??
      path.resolve(process.cwd(), '.data/worm-vault');
    const quarantineRoot =
      process.env.VAULT_INTAKE_QUARANTINE_ROOT ??
      path.resolve(process.cwd(), '.data/intake-quarantine');

    this.vault = new LocalWormVaultStorage({ vaultRoot, quarantineRoot });
    this.aiAnalyzer = new DeterministicZeroRetentionAiAnalyzer();
    this.notifications = new PluggableNotificationDispatcher();
  }
}

// ============================================================================
// 3. CRYPTOGRAPHIC KEY, ENVELOPE ENCRYPTION & TOKEN SERVICE
// ============================================================================

@Injectable()
export class CryptoService {
  private readonly accessSecret: Uint8Array;
  private readonly stepUpSecret: Uint8Array;
  public readonly masterKekHex: string;
  public readonly auditHmacSecret: string;

  constructor() {
    const isProd = process.env.NODE_ENV === 'production';

    const rawAccess = process.env.JWT_ACCESS_SECRET?.trim();
    if (!rawAccess && isProd) {
      throw new Error('JWT_ACCESS_SECRET is mandatory in production.');
    }
    this.accessSecret = new TextEncoder().encode(
      rawAccess ?? 'dev-legalos-access-secret-minimum-64-characters-long-2026-secure',
    );

    const rawStepUp = process.env.JWT_STEPUP_SECRET?.trim();
    if (!rawStepUp && isProd) {
      throw new Error('JWT_STEPUP_SECRET is mandatory in production.');
    }
    this.stepUpSecret = new TextEncoder().encode(
      rawStepUp ?? 'dev-legalos-stepup-secret-minimum-64-characters-long-2026-secure',
    );

    const rawKek = process.env.LEGALOS_MASTER_KEK_HEX?.trim();
    if (!rawKek && isProd) {
      throw new Error('LEGALOS_MASTER_KEK_HEX is mandatory in production.');
    }
    this.masterKekHex =
      rawKek ??
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const rawAudit = process.env.AUDIT_HMAC_SECRET?.trim();
    if (!rawAudit && isProd) {
      throw new Error('AUDIT_HMAC_SECRET is mandatory in production.');
    }
    this.auditHmacSecret =
      rawAudit ?? 'dev-legalos-audit-hmac-secret-minimum-64-chars-tamper-evident';
  }

  createTenantWrappedDek(tenantId: string): string {
    return generateWrappedTenantDek(this.masterKekHex, tenantId).wrappedDek;
  }

  encryptUserTotpSecret(userId: string, secretBase32: string): string {
    return encryptRootSecret(
      this.masterKekHex,
      secretBase32,
      `legalos:user-totp:${userId}`,
    );
  }

  decryptUserTotpSecret(userId: string, envelope: string): string {
    return decryptRootSecret(
      this.masterKekHex,
      envelope,
      `legalos:user-totp:${userId}`,
    );
  }

  encryptForTenant(params: {
    tenantId: string;
    wrappedDek: string;
    matterId?: string | null;
    fieldPurpose: string;
    plaintext: string;
  }): string {
    const dek = unwrapTenantDek(
      this.masterKekHex,
      params.tenantId,
      params.wrappedDek,
    );
    return encryptSensitiveField(dek, params.plaintext, {
      tenantId: params.tenantId,
      matterId: params.matterId ?? null,
      fieldPurpose: params.fieldPurpose,
    });
  }

  decryptForTenant(params: {
    tenantId: string;
    wrappedDek: string;
    matterId?: string | null;
    fieldPurpose: string;
    envelope: string;
  }): string {
    const dek = unwrapTenantDek(
      this.masterKekHex,
      params.tenantId,
      params.wrappedDek,
    );
    return decryptSensitiveField(dek, params.envelope, {
      tenantId: params.tenantId,
      matterId: params.matterId ?? null,
      fieldPurpose: params.fieldPurpose,
    });
  }

  async signAccessJwt(claims: LegalOsAuthClaims): Promise<string> {
    return new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(this.accessSecret);
  }

  async verifyAccessJwt(token: string): Promise<LegalOsAuthClaims> {
    const { payload } = await jwtVerify(token, this.accessSecret, {
      algorithms: ['HS256'],
    });
    if (payload.mode === 'WORKSPACE') {
      return {
        mode: 'WORKSPACE',
        sub: String(payload.sub),
        email: String(payload.email),
        tenantId: String(payload.tenantId),
        staffRole: payload.staffRole as StaffRole,
        mfaEnabled: Boolean(payload.mfaEnabled),
      };
    }
    if (payload.mode === 'PORTAL') {
      return {
        mode: 'PORTAL',
        sub: String(payload.sub),
        email: String(payload.email),
        mfaEnabled: Boolean(payload.mfaEnabled),
      };
    }
    throw new UnauthorizedException('Invalid session mode.');
  }

  async signStepUpToken(params: {
    userId: string;
    tenantId: string;
    purpose: Permission;
  }): Promise<string> {
    return new SignJWT({
      tenantId: params.tenantId,
      purpose: params.purpose,
      stepUp: true,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(params.userId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(this.stepUpSecret);
  }

  async verifyStepUpToken(params: {
    token: string;
    expectedUserId: string;
    expectedTenantId: string;
    expectedPurpose: Permission;
  }): Promise<{ valid: boolean; jti?: string; expiresAtIso?: string }> {
    try {
      const { payload } = await jwtVerify(params.token, this.stepUpSecret, {
        algorithms: ['HS256'],
      });
      const ok =
        payload.stepUp === true &&
        typeof payload.jti === 'string' &&
        payload.jti.length > 0 &&
        payload.sub === params.expectedUserId &&
        payload.tenantId === params.expectedTenantId &&
        payload.purpose === params.expectedPurpose;
      if (!ok) return { valid: false };
      return {
        valid: true,
        jti: String(payload.jti),
        expiresAtIso: new Date(
          ((payload.exp as number | undefined) ??
            Math.floor(Date.now() / 1000) + 300) * 1000,
        ).toISOString(),
      };
    } catch {
      return { valid: false };
    }
  }
}

@Injectable()
export class RateLimiterService {
  private readonly buckets = new Map<string, number[]>();

  assertWithinLimit(params: {
    key: string;
    maxRequests: number;
    windowMs: number;
  }): void {
    const now = Date.now();
    const cutoff = now - params.windowMs;
    const recent = (this.buckets.get(params.key) ?? []).filter(
      (ts) => ts > cutoff,
    );
    if (recent.length >= params.maxRequests) {
      throw new HttpException(
        'RATE_LIMIT_EXCEEDED: Too many authentication or verification attempts. Please wait and try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    recent.push(now);
    this.buckets.set(params.key, recent);
  }
}

// ============================================================================
// 4. TAMPER-EVIDENT HASH-CHAINED AUDIT SERVICE
// ============================================================================

@Injectable()
export class AuditLedgerService {
  constructor(private readonly crypto: CryptoService) {}

  async appendEvent(
    client: PoolClient,
    params: {
      tenantId: string;
      matterId?: string | null;
      actorUserId?: string | null;
      actorMode: 'WORKSPACE' | 'PORTAL' | 'SYSTEM';
      action: string;
      entityType: string;
      entityId: string;
      evidenceSha256?: string | null;
      payload: Record<string, unknown>;
    },
  ): Promise<{ id: string; seqNo: number; entryHash: string }> {
    const headRes = await client.query<{
      prev_seq: string;
      prev_hash: string;
    }>('SELECT prev_seq, prev_hash FROM acquire_audit_chain_head($1)', [
      params.tenantId,
    ]);

    const prevSeq = headRes.rows[0] ? Number(headRes.rows[0].prev_seq) : 0;
    const prevHash = headRes.rows[0]?.prev_hash ?? GENESIS_AUDIT_HASH;
    const seqNo = prevSeq + 1;
    const occurredAtIso = new Date().toISOString();
    const canonicalPayloadJson = canonicalizeJson(params.payload);

    const entryHash = computeAuditEntryHash(this.crypto.auditHmacSecret, {
      seqNo,
      prevHash,
      tenantId: params.tenantId,
      matterId: params.matterId ?? null,
      actorUserId: params.actorUserId ?? null,
      actorMode: params.actorMode,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      evidenceSha256: params.evidenceSha256 ?? null,
      canonicalPayloadJson,
      occurredAtIso,
    });

    const auditId = randomUUID();
    await client.query(
      `INSERT INTO audit_events (
        id, tenant_id, seq_no, prev_hash, entry_hash, matter_id,
        actor_user_id, actor_mode, action, entity_type, entity_id,
        evidence_sha256, canonical_payload_json, occurred_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz)`,
      [
        auditId,
        params.tenantId,
        seqNo,
        prevHash,
        entryHash,
        params.matterId ?? null,
        params.actorUserId ?? null,
        params.actorMode,
        params.action,
        params.entityType,
        params.entityId,
        params.evidenceSha256 ?? null,
        canonicalPayloadJson,
        occurredAtIso,
      ],
    );

    return {
      id: auditId,
      seqNo,
      entryHash,
    };
  }

  async verifyTenantChain(
    client: PoolClient,
    tenantId: string,
  ): Promise<AuditChainVerificationResult> {
    const res = await client.query<{
      seq_no: string;
      prev_hash: string;
      entry_hash: string;
      tenant_id: string;
      matter_id: string | null;
      actor_user_id: string | null;
      actor_mode: 'WORKSPACE' | 'PORTAL' | 'SYSTEM';
      action: string;
      entity_type: string;
      entity_id: string;
      evidence_sha256: string | null;
      canonical_payload_json: string;
      occurred_at: Date;
    }>(
      `SELECT
        seq_no, prev_hash, entry_hash, tenant_id, matter_id,
        actor_user_id, actor_mode, action, entity_type, entity_id,
        evidence_sha256, canonical_payload_json, occurred_at
       FROM audit_events
       WHERE tenant_id = $1
       ORDER BY seq_no ASC`,
      [tenantId],
    );

    const entries: PersistedAuditChainEntry[] = res.rows.map((r) => ({
      seqNo: Number(r.seq_no),
      prevHash: r.prev_hash,
      entryHash: r.entry_hash,
      tenantId: r.tenant_id,
      matterId: r.matter_id,
      actorUserId: r.actor_user_id,
      actorMode: r.actor_mode,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      evidenceSha256: r.evidence_sha256,
      canonicalPayloadJson: r.canonical_payload_json,
      occurredAtIso: r.occurred_at.toISOString(),
    }));

    return verifyAuditHashChain(this.crypto.auditHmacSecret, entries);
  }
}

// ============================================================================
// 5. GLOBAL ZERO-TRUST AUTH, RBAC & STEP-UP MFA GUARD
// ============================================================================

@Injectable()
export class LegalOsAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly crypto: CryptoService,
    private readonly db: DbService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      user?: LegalOsAuthClaims;
    }>();

    const authHeader = req.headers['authorization'];
    const rawBearer = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!rawBearer || !rawBearer.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing Bearer token.');
    }

    const token = rawBearer.slice(7).trim();
    let claims: LegalOsAuthClaims;
    try {
      claims = await this.crypto.verifyAccessJwt(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired session token.');
    }

    const isPortalRoute = this.reflector.getAllAndOverride<boolean>(
      IS_PORTAL_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (isPortalRoute) {
      if (claims.mode !== 'PORTAL') {
        throw new ForbiddenException(
          'Endpoint requires Unified Client Portal authentication.',
        );
      }
      // Live revocation check: ensure user still holds at least one active portal party grant
      const portalActive = await this.db.pool.query<{ active: boolean }>(
        'SELECT has_active_portal_membership($1) AS active',
        [claims.sub],
      );
      if (!portalActive.rows[0]?.active) {
        throw new ForbiddenException(
          'PORTAL_ACCESS_REVOKED: No active portal party access exists for this identity.',
        );
      }
      req.user = claims;
      return true;
    }

    if (claims.mode !== 'WORKSPACE') {
      throw new ForbiddenException(
        'Portal credentials cannot access firm/business workspace endpoints.',
      );
    }

    // Live staff membership & role check (prevents stale JWT privilege persistence after deactivation/demotion)
    const liveMemberRes = await this.db.pool.query<{ staff_role: StaffRole }>(
      'SELECT staff_role FROM tenant_members WHERE tenant_id = $1 AND user_id = $2 AND is_active = true',
      [claims.tenantId, claims.sub],
    );
    const liveRole = liveMemberRes.rows[0]?.staff_role;
    if (!liveRole) {
      throw new UnauthorizedException(
        'WORKSPACE_MEMBERSHIP_INACTIVE: Staff access has been deactivated.',
      );
    }
    claims.staffRole = liveRole;

    const requiredPerms =
      this.reflector.getAllAndOverride<Permission[]>(REQUIRED_PERMS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    let consumedStepUpInRequest = false;

    for (const perm of requiredPerms) {
      if (!hasStaffPermission(claims.staffRole, perm)) {
        throw new ForbiddenException(
          `Role ${claims.staffRole} lacks required permission: ${perm}`,
        );
      }

      if (requiresMfaStepUp(perm)) {
        const tenantRes = await this.db.pool.query<{
          require_mfa_step_up: boolean;
        }>('SELECT require_mfa_step_up FROM tenants WHERE id = $1', [
          claims.tenantId,
        ]);
        const mustStepUp = tenantRes.rows[0]?.require_mfa_step_up ?? true;

        if (mustStepUp) {
          const stepUpHdr = req.headers['x-step-up-token'];
          const rawStepUp = Array.isArray(stepUpHdr) ? stepUpHdr[0] : stepUpHdr;
          if (!rawStepUp) {
            throw new ForbiddenException(
              `STEP_UP_MFA_REQUIRED: High-assurance action "${perm}" requires an active MFA step-up token.`,
            );
          }
          const verifiedStepUp = await this.crypto.verifyStepUpToken({
            token: rawStepUp,
            expectedUserId: claims.sub,
            expectedTenantId: claims.tenantId,
            expectedPurpose: perm,
          });
          if (!verifiedStepUp.valid || !verifiedStepUp.jti) {
            throw new ForbiddenException(
              `INVALID_STEP_UP_TOKEN: MFA step-up token is expired or not scoped to "${perm}".`,
            );
          }

          if (!consumedStepUpInRequest) {
            const consumeRes = await this.db.pool.query(
              `INSERT INTO consumed_step_up_tokens (jti, user_id, tenant_id, purpose, expires_at)
               VALUES ($1,$2,$3,$4,$5::timestamptz)
               ON CONFLICT (jti) DO NOTHING
               RETURNING jti`,
              [
                verifiedStepUp.jti,
                claims.sub,
                claims.tenantId,
                perm,
                verifiedStepUp.expiresAtIso,
              ],
            );
            if (consumeRes.rows.length === 0) {
              throw new ForbiddenException(
                'STEP_UP_TOKEN_ALREADY_USED: Single-use MFA step-up token has already been consumed.',
              );
            }
            consumedStepUpInRequest = true;
          }
        }
      }
    }

    req.user = claims;
    return true;
  }
}

@Global()
@Module({
  providers: [
    DbService,
    InfrastructureService,
    CryptoService,
    RateLimiterService,
    AuditLedgerService,
    {
      provide: APP_GUARD,
      useClass: LegalOsAuthGuard,
    },
  ],
  exports: [
    DbService,
    InfrastructureService,
    CryptoService,
    RateLimiterService,
    AuditLedgerService,
  ],
})
export class SecurityModule {}
