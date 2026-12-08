// Account recovery and platform announcements, against a live PostgreSQL and
// the real API with a local stand-in for Resend:
// - forgot password never reveals whether an account exists; the emailed link
//   is single use, expires, needs the authenticator code where MFA is on, and
//   signs every session out;
// - platform announcements reach the right people (staff, clients or both),
//   need the admin's authenticator code, can be emailed, dismissed and
//   withdrawn, and are refused to anyone who isn't a platform admin.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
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
const ADMIN_PASS = 'PlatformAdminPass!2026';
const PARTNER_EMAIL = 'ada@ibekwe.ng';
const PARTNER_PASS = 'ManagingPartnerPass!2026';
const CLIENT_EMAIL = 'chidi@client.ng';
const CLIENT_PASS = 'ClientPortalPass!2026';

describe('LegalOS account recovery and announcements', () => {
  let tmpRoot;
  let pgCluster;
  let app;
  let baseUrl;
  let adminPool;
  let mailServer;
  const mail = [];
  let firm;
  let partnerSecret;
  let platformAuth;
  let platformSecret;
  let clientAuth;

  const post = (route, body, headers = {}) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const get = (route, headers = {}) => apiFetch(baseUrl, route, { headers });
  const bearer = (t) => ({ Authorization: `Bearer ${t}` });
  const resetTotpSteps = () =>
    adminPool.query('UPDATE users SET last_login_totp_step = NULL, last_stepup_totp_step = NULL');
  const lastMailTo = (to) => [...mail].reverse().find((m) => m.to[0] === to);
  const tokenFrom = (m) => /#token=([A-Za-z0-9_-]+)/.exec(m.text)?.[1];

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-account-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const bootstrapPool = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await bootstrapPool.query('CREATE DATABASE legalos');
    await bootstrapPool.end();

    mailServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        mail.push({ ...body, auth: req.headers.authorization, idempotencyKey: req.headers['idempotency-key'] });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: `em_${mail.length}` }));
      });
    });
    await new Promise((r) => mailServer.listen(0, '127.0.0.1', r));

    process.env.REMINDER_SWEEP_INTERVAL_MS = '0';
    process.env.CONTRACT_SWEEP_INTERVAL_MS = '0';
    process.env.ANNOUNCEMENT_EMAIL_PAUSE_MS = '0';
    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');
    process.env.SUPERADMIN_EMAIL = ADMIN_EMAIL;
    process.env.SUPERADMIN_INITIAL_PASSWORD = 'InitialPlatformPass!2026';
    process.env.RESEND_API_KEY = '"re_test_dummy"';
    process.env.EMAIL_FROM = '"LegalOS <noreply@legalos.test>"';
    process.env.RESEND_API_URL = `http://127.0.0.1:${mailServer.address().port}`;
    process.env.LEGALOS_PUBLIC_URL = 'https://legabriefcase.test';

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);

    const reg = await post('/api/v1/auth/register-tenant', {
      tenantName: 'Ibekwe & Co',
      enabledModules: ['PROPERTY'],
      requireMfaStepUp: false,
      adminFullName: 'Ada Ibekwe',
      adminEmail: PARTNER_EMAIL,
      adminPassword: PARTNER_PASS,
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    firm = reg.body;
    partnerSecret = firm.mfaProvisioning.totpSecretBase32;
    const m = await post('/api/v1/matters', { title: 'Plot 9', referenceCode: 'IB-1', module: 'PROPERTY' }, bearer(firm.accessToken));
    assert.equal(m.status, 201, JSON.stringify(m.body));
    const party = await post(
      `/api/v1/matters/${m.body.matterId}/parties`,
      { email: CLIENT_EMAIL, fullName: 'Chidi Okafor', partyRole: 'CLIENT', portalInitialPassword: CLIENT_PASS },
      bearer(firm.accessToken),
    );
    assert.equal(party.status, 201, JSON.stringify(party.body));

    // Platform admin: forced password change, then MFA.
    const first = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: 'InitialPlatformPass!2026' });
    const a1 = bearer(first.body.accessToken);
    await post('/api/v1/platform/password/change', { currentPassword: 'InitialPlatformPass!2026', newPassword: ADMIN_PASS }, a1);
    const second = await post('/api/v1/auth/login-platform', { email: ADMIN_EMAIL, password: ADMIN_PASS });
    const a2 = bearer(second.body.accessToken);
    platformSecret = (await post('/api/v1/platform/mfa/setup', {}, a2)).body.totpSecretBase32;
    await post('/api/v1/platform/mfa/enable', { totpCode: generateTotpCode(platformSecret) }, a2);
    platformAuth = a2;

    const cl = await post('/api/v1/auth/login-portal', { email: CLIENT_EMAIL, password: CLIENT_PASS });
    assert.equal(cl.status, 201, JSON.stringify(cl.body));
    clientAuth = bearer(cl.body.accessToken);
  });

  after(async () => {
    await adminPool?.end();
    await app?.close();
    mailServer?.close();
    pgCluster?.stop();
    for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'RESEND_API_URL', 'LEGALOS_PUBLIC_URL', 'ANNOUNCEMENT_EMAIL_PAUSE_MS']) delete process.env[k];
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  // ─── Forgot password ────────────────────────────────────────────────────

  it('answers the same way whether or not the account exists', async () => {
    const before = mail.length;
    const known = await post('/api/v1/auth/password/forgot', { email: CLIENT_EMAIL.toUpperCase() });
    const unknown = await post('/api/v1/auth/password/forgot', { email: 'nobody@nowhere.ng' });
    assert.equal(known.status, 201);
    assert.equal(unknown.status, 201);
    assert.deepEqual(known.body, unknown.body);
    assert.equal(mail.length, before + 1, 'only the real account gets an email');
    const m = lastMailTo(CLIENT_EMAIL);
    assert.equal(m.subject, 'Reset your LegalOS password');
    assert.equal(m.from, 'LegalOS <noreply@legalos.test>', 'quotes from the env value are removed');
    assert.equal(m.auth, 'Bearer re_test_dummy');
    assert.match(m.text, /https:\/\/legabriefcase\.test\/reset-password#token=/);
    assert.ok(m.html.includes('Open link') && !m.html.includes('<script'));
    const { rows } = await adminPool.query('SELECT token_hash FROM password_reset_tokens');
    assert.ok(rows.every((r) => !m.text.includes(r.token_hash)), 'only a hash of the token is stored');
  });

  it('rate-limits requests for one address', async () => {
    const r1 = await post('/api/v1/auth/password/forgot', { email: 'limit@nowhere.ng' });
    const r2 = await post('/api/v1/auth/password/forgot', { email: 'limit@nowhere.ng' });
    const r3 = await post('/api/v1/auth/password/forgot', { email: 'limit@nowhere.ng' });
    const r4 = await post('/api/v1/auth/password/forgot', { email: 'limit@nowhere.ng' });
    assert.deepEqual([r1.status, r2.status, r3.status, r4.status], [201, 201, 201, 429]);
  });

  it('resets a portal password once, and signs other sessions out', async () => {
    await post('/api/v1/auth/password/forgot', { email: CLIENT_EMAIL });
    const token = tokenFrom(lastMailTo(CLIENT_EMAIL));
    // access tokens carry whole-second timestamps; step past the second they were issued in
    await new Promise((r) => setTimeout(r, 1100));
    const check = await post('/api/v1/auth/password/reset/check', { token });
    assert.deepEqual(check.body, { valid: true, mfaRequired: false });
    const short = await post('/api/v1/auth/password/reset', { token, newPassword: 'short' });
    assert.equal(short.status, 400);
    const ok = await post('/api/v1/auth/password/reset', { token, newPassword: 'BrandNewClientPass!2026' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const again = await post('/api/v1/auth/password/reset', { token, newPassword: 'AnotherClientPass!2026' });
    assert.equal(again.status, 401);
    assert.match(again.body.message, /RESET_LINK_INVALID/);
    assert.deepEqual((await post('/api/v1/auth/password/reset/check', { token })).body, { valid: false, mfaRequired: false });
    // old access token is dead, old password fails, new one works
    assert.equal((await get('/api/v1/portal/matters', clientAuth)).status, 401);
    assert.equal((await post('/api/v1/auth/login-portal', { email: CLIENT_EMAIL, password: CLIENT_PASS })).status, 401);
    const fresh = await post('/api/v1/auth/login-portal', { email: CLIENT_EMAIL, password: 'BrandNewClientPass!2026' });
    assert.equal(fresh.status, 201);
    clientAuth = bearer(fresh.body.accessToken);
    assert.ok(lastMailTo(CLIENT_EMAIL).subject === 'Your LegalOS password was changed');
  });

  it('only the newest link works, and expired links are refused', async () => {
    await adminPool.query('DELETE FROM password_reset_tokens');
    await post('/api/v1/auth/password/forgot', { email: PARTNER_EMAIL });
    const older = tokenFrom(lastMailTo(PARTNER_EMAIL));
    await post('/api/v1/auth/password/forgot', { email: PARTNER_EMAIL });
    const newer = tokenFrom(lastMailTo(PARTNER_EMAIL));
    assert.notEqual(older, newer);
    assert.equal((await post('/api/v1/auth/password/reset/check', { token: older })).body.valid, false);
    assert.equal((await post('/api/v1/auth/password/reset/check', { token: newer })).body.valid, true);
    await adminPool.query("UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute'");
    assert.equal((await post('/api/v1/auth/password/reset/check', { token: newer })).body.valid, false);
    const late = await post('/api/v1/auth/password/reset', { token: newer, newPassword: 'LatePartnerPass!2026' });
    assert.equal(late.status, 401);
  });

  it('needs the authenticator code when the account has MFA, and audits the reset', async () => {
    await adminPool.query('DELETE FROM password_reset_tokens');
    // third request for this address in the window (the limit is 3)
    assert.equal((await post('/api/v1/auth/password/forgot', { email: PARTNER_EMAIL })).status, 201);
    const token = tokenFrom(lastMailTo(PARTNER_EMAIL));
    assert.deepEqual((await post('/api/v1/auth/password/reset/check', { token })).body, { valid: true, mfaRequired: true });
    const noCode = await post('/api/v1/auth/password/reset', { token, newPassword: 'ResetPartnerPass!2026' });
    assert.equal(noCode.status, 401);
    assert.match(noCode.body.message, /MFA_TOTP_REQUIRED/);
    const badCode = await post('/api/v1/auth/password/reset', { token, newPassword: 'ResetPartnerPass!2026', totpCode: '000000' });
    assert.equal(badCode.status, 401);
    assert.equal((await post('/api/v1/auth/password/reset/check', { token })).body.valid, true, 'a wrong code does not burn the link');
    await resetTotpSteps();
    const ok = await post('/api/v1/auth/password/reset', {
      token,
      newPassword: 'ResetPartnerPass!2026',
      totpCode: generateTotpCode(partnerSecret),
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal((await post('/api/v1/auth/refresh', { refreshToken: firm.refreshToken })).status, 401, 'sessions revoked');
    const audit = await adminPool.query("SELECT id FROM audit_events WHERE action = 'PASSWORD_RESET_BY_EMAIL'");
    assert.equal(audit.rows.length, 1);
    await resetTotpSteps();
    const login = await post('/api/v1/auth/login-workspace', {
      email: PARTNER_EMAIL,
      password: 'ResetPartnerPass!2026',
      totpCode: generateTotpCode(partnerSecret),
    });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    firm.accessToken = login.body.accessToken;
  });

  // ─── Announcements ──────────────────────────────────────────────────────

  it('lets only a platform admin post, with an authenticator code', async () => {
    const body = { title: 'Maintenance on Sunday', body: 'LegalOS will be unavailable 2am to 3am.', audience: 'ALL', totpCode: '123456' };
    assert.equal((await post('/api/v1/platform/announcements', body, bearer(firm.accessToken))).status, 403);
    assert.equal((await post('/api/v1/platform/announcements', body, clientAuth)).status, 403);
    assert.equal((await get('/api/v1/platform/announcements', bearer(firm.accessToken))).status, 403);
    const badCode = await post('/api/v1/platform/announcements', { ...body, totpCode: '000000' }, platformAuth);
    assert.equal(badCode.status, 401);
    const bad = await post('/api/v1/platform/announcements', { ...body, audience: 'EVERYONE' }, platformAuth);
    assert.equal(bad.status, 400);
    // platform sessions can't read workspace or portal banners
    assert.equal((await get('/api/v1/announcements/active', platformAuth)).status, 403);
  });

  it('shows staff-only notices to staff, and "everyone" notices to both; emails when asked', async () => {
    await resetTotpSteps();
    const list0 = await get('/api/v1/platform/announcements', platformAuth);
    assert.equal(list0.status, 200, JSON.stringify(list0.body));
    assert.deepEqual(list0.body.audienceCounts, { STAFF: 1, CLIENTS: 1, ALL: 2 });
    assert.equal(list0.body.emailAvailable, true);

    const staff = await post(
      '/api/v1/platform/announcements',
      { title: 'New deadlines view', body: 'Deadlines now show across all matters.', audience: 'STAFF', totpCode: generateTotpCode(platformSecret) },
      platformAuth,
    );
    assert.equal(staff.status, 201, JSON.stringify(staff.body));
    await resetTotpSteps();
    const mailBefore = mail.length;
    const all = await post(
      '/api/v1/platform/announcements',
      {
        title: 'Maintenance on Sunday',
        body: 'LegalOS will be unavailable from 2am to 3am <b>WAT</b>.',
        audience: 'ALL',
        sendEmail: true,
        totpCode: generateTotpCode(platformSecret),
      },
      platformAuth,
    );
    assert.equal(all.status, 201, JSON.stringify(all.body));

    const staffView = await get('/api/v1/announcements/active', bearer(firm.accessToken));
    assert.deepEqual(staffView.body.items.map((i) => i.title), ['Maintenance on Sunday', 'New deadlines view']);
    const clientView = await get('/api/v1/portal/announcements/active', clientAuth);
    assert.deepEqual(clientView.body.items.map((i) => i.title), ['Maintenance on Sunday']);
    // a staff token can't use the portal route and vice versa
    assert.equal((await get('/api/v1/portal/announcements/active', bearer(firm.accessToken))).status, 403);
    assert.equal((await get('/api/v1/announcements/active', clientAuth)).status, 403);

    // emails go out in the background
    for (let i = 0; i < 50 && mail.length < mailBefore + 2; i++) await new Promise((r) => setTimeout(r, 100));
    const sent = mail.slice(mailBefore);
    assert.deepEqual(sent.map((m) => m.to[0]).sort(), [CLIENT_EMAIL, PARTNER_EMAIL].sort());
    assert.ok(sent.every((m) => m.subject === 'Maintenance on Sunday' && /^ann-/.test(m.idempotencyKey)));
    assert.ok(sent.every((m) => m.html.includes('&lt;b&gt;WAT&lt;/b&gt;')), 'body is escaped');
    for (let i = 0; i < 20; i++) {
      const l = await get('/api/v1/platform/announcements', platformAuth);
      if (l.body.items[0].status === 'SENT') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const list = await get('/api/v1/platform/announcements', platformAuth);
    const row = list.body.items.find((i) => i.id === all.body.id);
    assert.equal(row.status, 'SENT');
    assert.equal(row.emailedCount, 2);

    // a repeat is refused
    await resetTotpSteps();
    const dup = await post(
      '/api/v1/platform/announcements',
      {
        title: 'Maintenance on Sunday',
        body: 'LegalOS will be unavailable from 2am to 3am <b>WAT</b>.',
        audience: 'ALL',
        totpCode: generateTotpCode(platformSecret),
      },
      platformAuth,
    );
    assert.equal(dup.status, 400);
  });

  it('dismissing hides it for that person only; withdrawing hides it for everyone', async () => {
    const staffAuth = bearer(firm.accessToken);
    const staffView = await get('/api/v1/announcements/active', staffAuth);
    const maint = staffView.body.items.find((i) => i.title === 'Maintenance on Sunday');
    assert.equal((await post(`/api/v1/announcements/${maint.id}/dismiss`, {}, staffAuth)).status, 201);
    assert.equal((await post(`/api/v1/announcements/${maint.id}/dismiss`, {}, staffAuth)).status, 201, 'idempotent');
    assert.ok(!(await get('/api/v1/announcements/active', staffAuth)).body.items.some((i) => i.id === maint.id));
    assert.ok((await get('/api/v1/portal/announcements/active', clientAuth)).body.items.some((i) => i.id === maint.id));
    assert.equal((await post('/api/v1/announcements/00000000-0000-4000-8000-000000000000/dismiss', {}, staffAuth)).status, 404);

    await resetTotpSteps();
    const w = await post(`/api/v1/platform/announcements/${maint.id}/withdraw`, { totpCode: generateTotpCode(platformSecret) }, platformAuth);
    assert.equal(w.status, 201, JSON.stringify(w.body));
    assert.ok(!(await get('/api/v1/portal/announcements/active', clientAuth)).body.items.some((i) => i.id === maint.id));
    await resetTotpSteps();
    const again = await post(`/api/v1/platform/announcements/${maint.id}/withdraw`, { totpCode: generateTotpCode(platformSecret) }, platformAuth);
    assert.equal(again.status, 400);
    // the app role cannot delete announcements, and can't list recipients outside a platform session
    const appPool = createPgPool(process.env.DATABASE_URL);
    try {
      await assert.rejects(appPool.query('DELETE FROM platform_announcements'), /permission denied/);
      await assert.rejects(appPool.query("SELECT * FROM platform_announcement_recipients('ALL', NULL, 10)"), /platform session/);
    } finally {
      await appPool.end();
    }
  });

  it('gives staff without two-step sign-in their own QR link, and never once it is on', async () => {
    const inv = await post(
      '/api/v1/auth/staff/invite',
      { fullName: 'Tunde Bakare', email: 'tunde@ibekwe.ng', staffRole: 'LAWYER', password: 'InvitedLawyerPass!2026' },
      bearer(firm.accessToken),
    );
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.ok(inv.body.otpAuthUri.includes(`secret=${inv.body.totpSecretBase32}`), 'invite returns a QR link');
    // Invited staff start with two-step sign-in on. Simulate an account that has it off.
    await adminPool.query(`UPDATE users SET totp_enabled = false WHERE email = 'tunde@ibekwe.ng'`);
    const login = await post('/api/v1/auth/login-workspace', { email: 'tunde@ibekwe.ng', password: 'InvitedLawyerPass!2026' });
    assert.equal(login.status, 201, JSON.stringify(login.body));
    const staff = bearer(login.body.accessToken);

    const setup = await get('/api/v1/auth/mfa/setup', staff);
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    assert.equal(setup.body.totpSecretBase32, inv.body.totpSecretBase32, 'their own key');
    assert.match(setup.body.otpAuthUri, /^otpauth:\/\/totp\/LegalOS:tunde%40ibekwe\.ng\?secret=[A-Z2-7]+&issuer=LegalOS/);
    assert.ok(setup.body.otpAuthUri.includes(`secret=${inv.body.totpSecretBase32}`));

    const on = await post('/api/v1/auth/mfa/enable', { totpCode: generateTotpCode(setup.body.totpSecretBase32) }, staff);
    assert.ok(on.status < 300, JSON.stringify(on.body));
    assert.equal((await get('/api/v1/auth/mfa/setup', staff)).status, 409, 'not shown once on');
    assert.equal((await get('/api/v1/auth/mfa/setup', bearer(firm.accessToken))).status, 409, 'partner already has it on');
    assert.ok((await get('/api/v1/auth/mfa/setup', clientAuth)).status >= 401, 'clients cannot ask');
    assert.ok((await get('/api/v1/auth/mfa/setup')).status >= 401, 'needs sign-in');
  });
});
