// Platform administration: bootstrap from SUPERADMIN_EMAIL, isolation between
// platform and workspace sessions, workspace suspension, and switching
// between workspaces.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool } from '../../packages/db/dist/index.js';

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

const ADMIN_EMAIL = 'ops@legalos.test';
const ADMIN_INITIAL = 'InitialPlatformPass!2026';
const ADMIN_NEW = 'RotatedPlatformPass!2026';

describe('LegalOS platform administration', () => {
  let tmpRoot;
  let pgCluster;
  let app;
  let baseUrl;
  let adminPool;
  let firmA;
  let firmB;
  let authA;
  let platformAuth;
  let platformRefresh;
  let platformSecret;

  const post = (route, body, headers = {}) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const get = (route, headers = {}) => apiFetch(baseUrl, route, { headers });
  const bearer = (t) => ({ Authorization: `Bearer ${t}` });
  // Tests run inside one TOTP window; clear the replay counters between uses.
  const resetTotpSteps = () =>
    adminPool.query('UPDATE users SET last_login_totp_step = NULL, last_stepup_totp_step = NULL');

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-platform-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const bootstrapPool = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await bootstrapPool.query('CREATE DATABASE legalos');
    await bootstrapPool.end();

    process.env.REMINDER_SWEEP_INTERVAL_MS = '0';
    process.env.CONTRACT_SWEEP_INTERVAL_MS = '0';
    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');
    process.env.SUPERADMIN_EMAIL = ` ${ADMIN_EMAIL.toUpperCase()} `;
    process.env.SUPERADMIN_INITIAL_PASSWORD = ADMIN_INITIAL;

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);

    const register = async (tenantName, adminEmail) => {
      const r = await post('/api/v1/auth/register-tenant', {
        tenantName,
        enabledModules: ['PROPERTY'],
        requireMfaStepUp: false,
        adminFullName: `${tenantName} Partner`,
        adminEmail,
        adminPassword: 'ManagingPartnerPass!2026',
      });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    };
    firmA = await register('Ibekwe & Co', 'ada@ibekwe.ng');
    firmB = await register('Lekki Chambers', 'tunde@lekkichambers.ng');
    authA = bearer(firmA.accessToken);
    const m = await post('/api/v1/matters', { title: 'Secret acquisition of Plot 9', referenceCode: 'IB-1', module: 'PROPERTY' }, authA);
    assert.equal(m.status, 201);
    // Ada also joins Lekki Chambers as a lawyer (existing account).
    const inv = await post(
      '/api/v1/auth/staff/invite',
      { email: 'ada@ibekwe.ng', fullName: 'Ada Ibekwe', password: 'UnusedForExisting!2026', staffRole: 'LAWYER' },
      bearer(firmB.accessToken),
    );
    assert.ok(inv.status === 201 || inv.status === 200, JSON.stringify(inv.body));
  });

  after(async () => {
    await adminPool?.end();
    await app?.close();
    pgCluster?.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('bootstraps the SUPERADMIN_EMAIL account with a forced password change', async () => {
    const { rows } = await adminPool.query(
      'SELECT email, is_platform_admin, must_change_password, totp_enabled FROM users WHERE is_platform_admin',
    );
    assert.deepEqual(rows, [{ email: ADMIN_EMAIL, is_platform_admin: true, must_change_password: true, totp_enabled: false }]);
  });

  it('refuses platform sign-in for workspace users and wrong passwords alike', async () => {
    const staff = await post('/api/v1/auth/login-platform', { email: 'ada@ibekwe.ng', password: 'ManagingPartnerPass!2026' });
    assert.equal(staff.status, 401);
    const wrong = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: 'WrongPassword!2026' });
    assert.equal(wrong.status, 401);
    assert.equal(staff.body.message, wrong.body.message);
    // and the platform account has no workspace to sign in to
    const asWorkspace = await post('/api/v1/auth/login-workspace', { email: ADMIN_EMAIL, password: ADMIN_INITIAL });
    assert.notEqual(asWorkspace.status, 201);
  });

  it('keeps a fresh platform admin to password change until it is done', async () => {
    const login = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: ADMIN_INITIAL });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    assert.equal(login.body.mustChangePassword, true);
    const auth = bearer(login.body.accessToken);
    const me = await get('/api/v1/platform/me', auth);
    assert.equal(me.body.mustChangePassword, true);
    const list = await get('/api/v1/platform/workspaces', auth);
    assert.equal(list.status, 403);
    assert.match(list.body.message, /PASSWORD_CHANGE_REQUIRED/);
    const changed = await post('/api/v1/platform/password/change', { currentPassword: ADMIN_INITIAL, newPassword: ADMIN_NEW }, auth);
    assert.equal(changed.status, 201, JSON.stringify(changed.body));
    // password change signs every session out
    const replay = await post('/api/v1/auth/refresh', { refreshToken: login.body.refreshToken });
    assert.equal(replay.status, 401);
  });

  it('requires MFA before workspace administration, then requires it at sign-in', async () => {
    const login = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: ADMIN_NEW });
    assert.equal(login.status, 201);
    const auth = bearer(login.body.accessToken);
    const list = await get('/api/v1/platform/workspaces', auth);
    assert.equal(list.status, 403);
    assert.match(list.body.message, /MFA_NOT_PROVISIONED/);
    const setup = await post('/api/v1/platform/mfa/setup', {}, auth);
    assert.equal(setup.status, 201);
    platformSecret = setup.body.totpSecretBase32;
    const enable = await post('/api/v1/platform/mfa/enable', { totpCode: generateTotpCode(platformSecret) }, auth);
    assert.equal(enable.status, 201, JSON.stringify(enable.body));
    const again = await post('/api/v1/platform/mfa/setup', {}, auth);
    assert.equal(again.status, 400, 'an enabled secret cannot be replaced');

    await resetTotpSteps();
    const noCode = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: ADMIN_NEW });
    assert.equal(noCode.status, 401);
    const withCode = await post('/api/v1/auth/login-platform', {
      email: ADMIN_EMAIL,
      password: ADMIN_NEW,
      totpCode: generateTotpCode(platformSecret),
    });
    assert.equal(withCode.status, 201, JSON.stringify(withCode.body));
    platformAuth = bearer(withCode.body.accessToken);
    platformRefresh = withCode.body.refreshToken;
  });

  it('lists workspaces with counts only, never matter contents', async () => {
    const list = await get('/api/v1/platform/workspaces', platformAuth);
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 2);
    const a = list.body.find((w) => w.name === 'Ibekwe & Co');
    assert.equal(a.matterCount, 1);
    assert.equal(a.activeStaff, 1);
    assert.doesNotMatch(JSON.stringify(list.body), /Secret acquisition|IB-1/);
  });

  it('keeps platform and workspace sessions apart', async () => {
    assert.equal((await get('/api/v1/matters', platformAuth)).status, 403);
    assert.equal((await get('/api/v1/auth/workspaces', platformAuth)).status, 403);
    assert.equal((await get('/api/v1/platform/workspaces', authA)).status, 403);
    assert.equal((await get('/api/v1/platform/me', authA)).status, 403);
    // the overview function refuses any non-platform session, even for the app role
    const appPool = createPgPool(process.env.DATABASE_URL);
    try {
      const client = await appPool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.mode', 'WORKSPACE', true)");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [firmA.tenant.id]);
        await assert.rejects(client.query('SELECT * FROM platform_workspace_overview()'), /requires a platform session/);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await appPool.end();
    }
  });

  it('lets staff list and switch between their workspaces', async () => {
    const mine = await get('/api/v1/auth/workspaces', authA);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.workspaces.map((w) => w.name).sort(), ['Ibekwe & Co', 'Lekki Chambers']);
    const sw = await post('/api/v1/auth/switch-workspace', { tenantId: firmB.tenant.id }, authA);
    assert.equal(sw.status, 201, JSON.stringify(sw.body));
    assert.equal(sw.body.tenant.name, 'Lekki Chambers');
    assert.equal(sw.body.user.staffRole, 'LAWYER');
    const matters = await get('/api/v1/matters', bearer(sw.body.accessToken));
    assert.equal(matters.status, 200);
    assert.doesNotMatch(JSON.stringify(matters.body), /Secret acquisition/);
    // not a member of a third, made-up workspace
    const bad = await post('/api/v1/auth/switch-workspace', { tenantId: '00000000-0000-4000-8000-000000000000' }, authA);
    assert.equal(bad.status, 403);
    // Tunde is only in Lekki Chambers
    const tunde = await post('/api/v1/auth/switch-workspace', { tenantId: firmA.tenant.id }, bearer(firmB.accessToken));
    assert.equal(tunde.status, 403);
  });

  it('suspends a workspace: staff are locked out at once and it is audited', async () => {
    await resetTotpSteps();
    const noReason = await post(
      `/api/v1/platform/workspaces/${firmA.tenant.id}/suspend`,
      { totpCode: generateTotpCode(platformSecret) },
      platformAuth,
    );
    assert.equal(noReason.status, 400);
    const badCode = await post(
      `/api/v1/platform/workspaces/${firmA.tenant.id}/suspend`,
      { totpCode: '000000', reason: 'Unpaid subscription' },
      platformAuth,
    );
    assert.equal(badCode.status, 401);
    const code = generateTotpCode(platformSecret);
    const ok = await post(
      `/api/v1/platform/workspaces/${firmA.tenant.id}/suspend`,
      { totpCode: code, reason: 'Unpaid subscription' },
      platformAuth,
    );
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const replay = await post(`/api/v1/platform/workspaces/${firmB.tenant.id}/suspend`, { totpCode: code, reason: 'Replay attempt' }, platformAuth);
    assert.equal(replay.status, 401, 'a step-up code is single use');

    const denied = await get('/api/v1/matters', authA);
    assert.equal(denied.status, 403);
    assert.match(denied.body.message, /WORKSPACE_SUSPENDED/);
    assert.equal((await post('/api/v1/auth/refresh', { refreshToken: firmA.refreshToken })).status, 401);
    const login = await post('/api/v1/auth/login-workspace', {
      email: 'ada@ibekwe.ng',
      password: 'ManagingPartnerPass!2026',
      totpCode: generateTotpCode(firmA.mfaProvisioning.totpSecretBase32),
      tenantId: firmA.tenant.id,
    });
    assert.equal(login.status, 403);
    assert.match(login.body.message, /WORKSPACE_SUSPENDED/);

    // Ada can still work in Lekki Chambers, but cannot switch back into the suspended one.
    await resetTotpSteps();
    const intoB = await post('/api/v1/auth/login-workspace', {
      email: 'ada@ibekwe.ng',
      password: 'ManagingPartnerPass!2026',
      totpCode: generateTotpCode(firmA.mfaProvisioning.totpSecretBase32),
    });
    assert.equal(intoB.status, 201, JSON.stringify(intoB.body));
    assert.equal(intoB.body.tenant.name, 'Lekki Chambers', 'sign-in skips the suspended workspace');
    const back = await post('/api/v1/auth/switch-workspace', { tenantId: firmA.tenant.id }, bearer(intoB.body.accessToken));
    assert.equal(back.status, 403);

    const { rows } = await adminPool.query(
      "SELECT actor_mode, actor_user_id, canonical_payload_json FROM audit_events WHERE tenant_id = $1 AND action = 'PLATFORM_WORKSPACE_SUSPENDED'",
      [firmA.tenant.id],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor_mode, 'SYSTEM');
    assert.equal(JSON.parse(rows[0].canonical_payload_json).reason, 'Unpaid subscription');
  });

  it('reinstates a workspace', async () => {
    await resetTotpSteps();
    const ok = await post(
      `/api/v1/platform/workspaces/${firmA.tenant.id}/reinstate`,
      { totpCode: generateTotpCode(platformSecret) },
      platformAuth,
    );
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    await resetTotpSteps();
    const login = await post('/api/v1/auth/login-workspace', {
      email: 'ada@ibekwe.ng',
      password: 'ManagingPartnerPass!2026',
      totpCode: generateTotpCode(firmA.mfaProvisioning.totpSecretBase32),
      tenantId: firmA.tenant.id,
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
  });

  it('cuts off a platform admin whose flag is removed', async () => {
    await adminPool.query('UPDATE users SET is_platform_admin = false WHERE email = $1', [ADMIN_EMAIL]);
    const list = await get('/api/v1/platform/workspaces', platformAuth);
    assert.equal(list.status, 403);
    assert.equal((await post('/api/v1/auth/refresh', { refreshToken: platformRefresh })).status, 403);
  });
});
