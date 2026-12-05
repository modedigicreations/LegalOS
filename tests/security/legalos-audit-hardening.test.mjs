// Regression tests for the security & bug audit (Dec 2026).
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import {
  createPgPool,
  resolveAppRolePassword,
  withWorkspaceContext,
} from '../../packages/db/dist/index.js';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

async function apiFetch(baseUrl, route, options = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

const pdf = (text) => Buffer.from(`%PDF-1.4 ${text}`).toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('LegalOS audit hardening regressions', () => {
  let tmpRoot;
  let pgCluster;
  let app;
  let baseUrl;
  let adminPool;
  let appPool;
  let firm;
  let auth; // managing partner headers
  let paralegal;
  let paralegalAuth;
  let partner;

  const APP_DB_PASSWORD = 'audit-test-app-role-password-9f3k2';

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-audit-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });

    const bootstrapPool = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await bootstrapPool.query('CREATE DATABASE legalos');
    await bootstrapPool.end();

    process.env.LEGALOS_APP_DB_PASSWORD = APP_DB_PASSWORD;
    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:${APP_DB_PASSWORD}@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    appPool = createPgPool(process.env.DATABASE_URL);

    const reg = await apiFetch(baseUrl, '/api/v1/auth/register-tenant', {
      method: 'POST',
      body: {
        tenantName: 'Okafor Legal Practice',
        enabledModules: ['PROPERTY', 'CONTRACTS'],
        requireMfaStepUp: false,
        adminFullName: 'Ngozi Okafor',
        adminEmail: 'ngozi@okaforlegal.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
    });
    assert.equal(reg.status, 201);
    firm = reg.body;
    auth = { Authorization: `Bearer ${firm.accessToken}` };

    const invite = async (email, staffRole) => {
      const res = await apiFetch(baseUrl, '/api/v1/auth/staff/invite', {
        method: 'POST',
        headers: auth,
        body: { email, fullName: `Staff ${staffRole}`, password: 'InvitedStaffPass!2026', staffRole },
      });
      assert.equal(res.status, 201);
      const login = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
        method: 'POST',
        body: {
          email,
          password: 'InvitedStaffPass!2026',
          totpCode: generateTotpCode(res.body.totpSecretBase32),
        },
      });
      assert.equal(login.status, 201);
      return { ...res.body, ...login.body };
    };
    paralegal = await invite('chidi@okaforlegal.ng', 'PARALEGAL');
    paralegalAuth = { Authorization: `Bearer ${paralegal.accessToken}` };
    partner = await invite('emeka@okaforlegal.ng', 'PARTNER');
  });

  after(async () => {
    if (appPool) await appPool.end().catch(() => {});
    if (adminPool) await adminPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.LEGALOS_APP_DB_PASSWORD;
  });

  it('app DB role uses LEGALOS_APP_DB_PASSWORD; production refuses the dev default', async () => {
    const ok = await appPool.query('SELECT current_user AS u');
    assert.equal(ok.rows[0].u, 'legalos_app');
    assert.throws(
      () => resolveAppRolePassword({ NODE_ENV: 'production' }),
      /LEGALOS_APP_DB_PASSWORD/,
    );
    assert.throws(
      () => resolveAppRolePassword({ NODE_ENV: 'production', LEGALOS_APP_DB_PASSWORD: 'legalos_dev_password' }),
      /LEGALOS_APP_DB_PASSWORD/,
    );
    assert.equal(
      resolveAppRolePassword({ NODE_ENV: 'production', LEGALOS_APP_DB_PASSWORD: 'a-very-long-real-password-1' }),
      'a-very-long-real-password-1',
    );
  });

  it('production refuses weak, reused or development secrets', async () => {
    const { resolveCryptoSecrets } = await import('../../apps/api/dist/security/security.module.js');
    assert.throws(() => resolveCryptoSecrets({}, true), /JWT_ACCESS_SECRET is mandatory/);
    const strong = {
      JWT_ACCESS_SECRET: 'Kq8#vW2mZ!pL9xR4tY7uB3nC6eF1gH5jA0sD',
      JWT_STEPUP_SECRET: 'Zx9!mN3bV7cQ2wE6rT1yU5iO8pA4sD0fGhJk',
      AUDIT_HMAC_SECRET: 'Pl0@kM9nJ8bH7gV6fC5xD4sZ3aQ2wE1rTyUi',
      LEGALOS_MASTER_KEK_HEX: '9f2c4e6a8b1d3f5e7c9a0b2d4f6e8a1c3e5b7d9f0a2c4e6b8d1f3a5c7e9b0d2f',
    };
    assert.doesNotThrow(() => resolveCryptoSecrets(strong, true));
    assert.throws(
      () => resolveCryptoSecrets({ ...strong, JWT_STEPUP_SECRET: strong.JWT_ACCESS_SECRET }, true),
      /must all differ/,
    );
    assert.throws(
      () => resolveCryptoSecrets({ ...strong, JWT_ACCESS_SECRET: 'short' }, true),
      /at least 32/,
    );
    assert.throws(
      () => resolveCryptoSecrets({ ...strong, LEGALOS_MASTER_KEK_HEX: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' }, true),
      /LEGALOS_MASTER_KEK_HEX/,
    );
    assert.throws(
      () => resolveCryptoSecrets({ ...strong, AUDIT_HMAC_SECRET: 'dev-legalos-audit-hmac-secret-minimum-64-chars-tamper-evident' }, true),
      /development/,
    );
    // Development keeps working with no env at all.
    assert.doesNotThrow(() => resolveCryptoSecrets({}, false));
  });

  it('a step-up TOTP code cannot be replayed', async () => {
    const code = generateTotpCode(firm.mfaProvisioning.totpSecretBase32);
    const first = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: auth,
      body: { totpCode: code, purpose: 'milestone:verify' },
    });
    assert.equal(first.status, 201);
    const replay = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: auth,
      body: { totpCode: code, purpose: 'milestone:verify' },
    });
    assert.equal(replay.status, 401);
    assert.match(String(replay.body.message), /REPLAY_BLOCKED/);
  });

  it('staff without party_visibility:grant cannot share with portal parties', async () => {
    const m = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: auth,
      body: { title: 'Lekki Phase 1 Duplex', referenceCode: 'OKL-VIS-01', module: 'PROPERTY' },
    });
    assert.equal(m.status, 201);
    const matterId = m.body.matterId;

    const sharedUpload = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
      method: 'POST',
      headers: paralegalAuth,
      body: {
        title: 'Survey plan',
        fileName: 'survey.pdf',
        mimeType: 'application/pdf',
        contentBase64: pdf('survey'),
        visibilityScope: 'ALL_PORTAL_PARTIES',
      },
    });
    assert.equal(sharedUpload.status, 403);

    const internalUpload = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
      method: 'POST',
      headers: paralegalAuth,
      body: { title: 'Survey plan', fileName: 'survey.pdf', mimeType: 'application/pdf', contentBase64: pdf('survey 2') },
    });
    assert.equal(internalUpload.status, 201);

    const explicitMs = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/milestones`, {
      method: 'POST',
      headers: paralegalAuth,
      body: { title: 'Shared milestone', sequenceOrder: 9, visibilityScope: 'ALL_PORTAL_PARTIES' },
    });
    assert.equal(explicitMs.status, 403);

    // Schema default (ALL_PORTAL_PARTIES) is downgraded to internal for a paralegal.
    const defaultMs = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/milestones`, {
      method: 'POST',
      headers: paralegalAuth,
      body: { title: 'Default milestone', sequenceOrder: 10 },
    });
    assert.equal(defaultMs.status, 201);
    const row = await adminPool.query('SELECT visibility_scope FROM milestones WHERE id = $1', [
      defaultMs.body.milestoneId,
    ]);
    assert.equal(row.rows[0].visibility_scope, 'INTERNAL_ONLY');

    // A lawyer-grade role can still share.
    const mpMs = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/milestones`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Partner shared milestone', sequenceOrder: 11 },
    });
    assert.equal(mpMs.status, 201);
    const mpRow = await adminPool.query('SELECT visibility_scope FROM milestones WHERE id = $1', [
      mpMs.body.milestoneId,
    ]);
    assert.equal(mpRow.rows[0].visibility_scope, 'ALL_PORTAL_PARTIES');
  });

  it('milestones and payment stages cannot be re-verified with new evidence', async () => {
    const m = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: auth,
      body: { title: 'Ikeja GRA Plot', referenceCode: 'OKL-PAY-01', module: 'PROPERTY' },
    });
    const matterId = m.body.matterId;
    const doc = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Evidence', fileName: 'e.pdf', mimeType: 'application/pdf', contentBase64: pdf('evidence A') },
    });
    const doc2 = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Evidence B', fileName: 'e2.pdf', mimeType: 'application/pdf', contentBase64: pdf('evidence B') },
    });
    const ms = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/milestones`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Consent obtained', sequenceOrder: 1 },
    });
    const verify = (evId) =>
      apiFetch(baseUrl, `/api/v1/matters/${matterId}/milestones/${ms.body.milestoneId}/verify`, {
        method: 'POST',
        headers: auth,
        body: { evidenceDocumentVersionId: evId, verificationNotes: 'Checked original' },
      });
    assert.equal((await verify(doc.body.versionId)).status, 201);
    const again = await verify(doc2.body.versionId);
    assert.equal(again.status, 409);
    assert.match(String(again.body.message), /MILESTONE_ALREADY_VERIFIED/);

    const stage = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/payment-stages`, {
      method: 'POST',
      headers: auth,
      body: {
        stageName: 'Balance',
        sequenceOrder: 1,
        amountMinor: 1000,
        beneficiaryLabel: 'Vendor',
        prerequisiteMilestoneIds: [ms.body.milestoneId],
      },
    });
    assert.equal(stage.status, 201);
    const verifyStage = (evId) =>
      apiFetch(baseUrl, `/api/v1/matters/${matterId}/payment-stages/${stage.body.paymentStageId}/verify`, {
        method: 'POST',
        headers: auth,
        body: { receiptDocumentVersionId: evId },
      });
    assert.equal((await verifyStage(doc.body.versionId)).status, 201);
    const stageAgain = await verifyStage(doc2.body.versionId);
    assert.equal(stageAgain.status, 409);
    assert.match(String(stageAgain.body.message), /PAYMENT_STAGE_ALREADY_VERIFIED/);
  });

  it('concurrent new versions of one document get distinct version numbers', async () => {
    const m = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: auth,
      body: { title: 'Versioning matter', referenceCode: 'OKL-VER-01', module: 'PROPERTY' },
    });
    const matterId = m.body.matterId;
    const base = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
      method: 'POST',
      headers: auth,
      body: { title: 'Deed', fileName: 'deed.pdf', mimeType: 'application/pdf', contentBase64: pdf('deed v1') },
    });
    const uploads = await Promise.all(
      [2, 3, 4, 5].map((n) =>
        apiFetch(baseUrl, `/api/v1/matters/${matterId}/documents`, {
          method: 'POST',
          headers: auth,
          body: {
            title: 'Deed',
            fileName: 'deed.pdf',
            mimeType: 'application/pdf',
            contentBase64: pdf(`deed v${n}`),
            parentDocumentId: base.body.documentId,
          },
        }),
      ),
    );
    for (const u of uploads) assert.equal(u.status, 201);
    const nos = uploads.map((u) => u.body.versionNo).sort();
    assert.deepEqual(nos, [2, 3, 4, 5]);
  });

  it('handoff keeps restriction and ethical walls and only allows spec flows', async () => {
    const m = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: auth,
      body: { title: 'Confidential acquisition', referenceCode: 'OKL-RST-01', module: 'PROPERTY', isRestricted: true },
    });
    assert.equal(m.status, 201);
    const matterId = m.body.matterId;
    const wall = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/ethical-walls`, {
      method: 'POST',
      headers: auth,
      body: { excludedUserId: partner.userId, reason: 'Acted for the counterparty' },
    });
    assert.equal(wall.status, 201);

    const badFlow = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/cross-module-handoff`, {
      method: 'POST',
      headers: auth,
      body: {
        targetModule: 'CONTRACTS',
        linkType: 'CONTRACTS_TO_LITIGATION',
        newMatterTitle: 'Wrong flow',
        newMatterReferenceCode: 'OKL-RST-BAD',
      },
    });
    assert.equal(badFlow.status, 400);

    const handoff = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/cross-module-handoff`, {
      method: 'POST',
      headers: auth,
      body: {
        targetModule: 'CONTRACTS',
        linkType: 'PROPERTY_TO_CONTRACTS',
        newMatterTitle: 'Confidential SPA',
        newMatterReferenceCode: 'OKL-RST-02',
      },
    });
    assert.equal(handoff.status, 201);
    const target = handoff.body.targetMatterId;
    const row = await adminPool.query('SELECT is_restricted FROM matters WHERE id = $1', [target]);
    assert.equal(row.rows[0].is_restricted, true);
    const walls = await adminPool.query(
      'SELECT excluded_user_id FROM matter_ethical_walls WHERE matter_id = $1',
      [target],
    );
    assert.deepEqual(walls.rows.map((r) => r.excluded_user_id), [partner.userId]);

    // The walled-off partner can see neither matter, nor write timeline rows into it via SQL.
    const partnerLogin = await apiFetch(baseUrl, '/api/v1/matters/' + target, {
      headers: { Authorization: `Bearer ${partner.accessToken}` },
    });
    assert.equal(partnerLogin.status, 404);
    await assert.rejects(
      withWorkspaceContext(appPool, { tenantId: firm.tenant.id, userId: partner.userId }, (c) =>
        c.query(
          `INSERT INTO timeline_events (tenant_id, matter_id, event_type, summary, actor_label)
           VALUES ($1,$2,'NOTE','forged','Emeka')`,
          [firm.tenant.id, target],
        ),
      ),
      /row-level security/,
    );
  });

  it('portal matter view does not leak the internal matter description', async () => {
    const m = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: auth,
      body: {
        title: 'Victoria Island Office',
        referenceCode: 'OKL-POR-01',
        module: 'PROPERTY',
        description: 'INTERNAL: client may accept 20% lower price',
      },
    });
    const matterId = m.body.matterId;
    const party = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/parties`, {
      method: 'POST',
      headers: auth,
      body: {
        email: 'buyer@example.ng',
        fullName: 'Tola Buyer',
        partyRole: 'BUYER',
        portalInitialPassword: 'BuyerPortalPass!2026',
      },
    });
    assert.equal(party.status, 201);
    const login = await apiFetch(baseUrl, '/api/v1/auth/login-portal', {
      method: 'POST',
      body: { email: 'buyer@example.ng', password: 'BuyerPortalPass!2026' },
    });
    assert.equal(login.status, 201);
    const view = await apiFetch(baseUrl, `/api/v1/portal/matters/${matterId}`, {
      headers: { Authorization: `Bearer ${login.body.accessToken}` },
    });
    assert.equal(view.status, 200);
    assert.equal(view.body.matter.description, undefined);
    assert.equal(view.body.matter.tenant_id, undefined);
    assert.doesNotMatch(JSON.stringify(view.body), /20% lower price/);

    // Portal users can change their own password, which ends their sessions.
    const change = await apiFetch(baseUrl, '/api/v1/auth/portal/password/change', {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.body.accessToken}` },
      body: { currentPassword: 'BuyerPortalPass!2026', newPassword: 'MyOwnNewPortalPass!88' },
    });
    assert.equal(change.status, 201);
    const relogin = await apiFetch(baseUrl, '/api/v1/auth/login-portal', {
      method: 'POST',
      body: { email: 'buyer@example.ng', password: 'MyOwnNewPortalPass!88' },
    });
    assert.equal(relogin.status, 201);
  });

  it('change-password kills old access and refresh tokens', async () => {
    await sleep(1100); // access token must predate the change by >= 1s (JWT iat granularity)
    const wrong = await apiFetch(baseUrl, '/api/v1/auth/password/change', {
      method: 'POST',
      headers: paralegalAuth,
      body: { currentPassword: 'not-my-password', newPassword: 'ChidiOwnPassword!2026' },
    });
    assert.equal(wrong.status, 401);

    const change = await apiFetch(baseUrl, '/api/v1/auth/password/change', {
      method: 'POST',
      headers: paralegalAuth,
      body: { currentPassword: 'InvitedStaffPass!2026', newPassword: 'ChidiOwnPassword!2026' },
    });
    assert.equal(change.status, 201);

    const oldAccess = await apiFetch(baseUrl, '/api/v1/matters', { headers: paralegalAuth });
    assert.equal(oldAccess.status, 401);
    assert.match(String(oldAccess.body.message), /SESSION_SUPERSEDED/);

    const oldRefresh = await apiFetch(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: paralegal.refreshToken },
    });
    assert.equal(oldRefresh.status, 401);

    await sleep(1100);
    const oldPw = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
      method: 'POST',
      body: {
        email: 'chidi@okaforlegal.ng',
        password: 'InvitedStaffPass!2026',
        totpCode: generateTotpCode(paralegal.totpSecretBase32, Date.now() + 30_000),
      },
    });
    assert.equal(oldPw.status, 401);
    const newPw = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
      method: 'POST',
      body: {
        email: 'chidi@okaforlegal.ng',
        password: 'ChidiOwnPassword!2026',
        totpCode: generateTotpCode(paralegal.totpSecretBase32, Date.now() + 30_000),
      },
    });
    assert.equal(newPw.status, 201);
    const fresh = await apiFetch(baseUrl, '/api/v1/matters', {
      headers: { Authorization: `Bearer ${newPw.body.accessToken}` },
    });
    assert.equal(fresh.status, 200);
  });

  it('rate limiter forgets idle keys', async () => {
    const { RateLimiterService } = await import('../../apps/api/dist/security/security.module.js');
    const limiter = new RateLimiterService();
    for (let i = 0; i < 500; i += 1) {
      limiter.assertWithinLimit({ key: `k${i}`, maxRequests: 5, windowMs: 1 });
    }
    assert.equal(limiter.size, 500);
    await sleep(5);
    limiter.lastSweep = 0; // force the next call to sweep
    limiter.assertWithinLimit({ key: 'fresh', maxRequests: 5, windowMs: 60_000 });
    assert.equal(limiter.size, 1);
  });
});
