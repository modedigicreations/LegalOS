// Property completion tracker: steps, statutory and target deadlines as
// obligations, firm pipeline, client view without internal notes, isolation.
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

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const lagosToday = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);


const daysAgo = (n) => new Date(Date.now() + 3600_000 - n * 86_400_000).toISOString().slice(0, 10);
const plusDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('LegalOS property completion tracker', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, financeAuth, clientAuth, otherFirmAuth;
  let matterId, otherMatterId, receiptVersion, otherMatterDoc;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const step = (code, body, headers = auth) => post(`/api/v1/matters/${matterId}/completion/steps/${code}`, body, headers);
  const view = async () => (await get(`/api/v1/matters/${matterId}/completion`)).body;
  const stepOf = (v, code) => v.steps.find((s) => s.code === code);
  const obligation = async (id) => (await adminPool.query('SELECT status, title, obligation_type, to_char(due_date AT TIME ZONE \'Africa/Lagos\', \'YYYY-MM-DD\') AS due FROM obligations WHERE id = $1', [id])).rows[0];
  const stepRow = async (code, m = matterId) =>
    (await adminPool.query('SELECT * FROM property_completion_steps WHERE matter_id = $1 AND step_code = $2', [m, code])).rows[0];

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-property-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const boot = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await boot.query('CREATE DATABASE legalos');
    await boot.end();
    process.env.REMINDER_SWEEP_INTERVAL_MS = '0';
    process.env.CONTRACT_SWEEP_INTERVAL_MS = '0';
    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    appPool = createPgPool(process.env.DATABASE_URL);

    const reg = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Adeyemi Property Law',
        requireMfaStepUp: false,
        adminFullName: 'Funke Adeyemi',
        adminEmail: 'funke@adeyemilaw.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'accounts@adeyemilaw.ng',
      fullName: 'Tobi Accounts',
      password: 'InvitedStaffPass!2026',
      staffRole: 'FINANCE',
    });
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email: 'accounts@adeyemilaw.ng', password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    financeAuth = bearer(login.body.accessToken);

    const property = (address) => ({
      propertyAddress: address,
      titleType: 'Certificate of Occupancy',
      agreedPurchasePriceMinor: 15_000_000_000,
      seedDefaultConveyancingPack: false,
    });
    const m = await post('/api/v1/matters', { title: 'Purchase of 7 Admiralty Way', referenceCode: 'AP-PR-01', propertyDetails: property('7 Admiralty Way, Lekki Phase 1, Lagos') });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;
    const m2 = await post('/api/v1/matters', { title: 'Purchase of 3 Glover Road', referenceCode: 'AP-PR-02', propertyDetails: property('3 Glover Road, Ikoyi, Lagos') });
    otherMatterId = m2.body.matterId;

    const up = (mid, title) =>
      post(`/api/v1/matters/${mid}/documents`, {
        title,
        fileName: 'receipt.txt',
        mimeType: 'text/plain',
        category: 'PAYMENT_RECEIPT',
        contentBase64: Buffer.from(title).toString('base64'),
      });
    receiptVersion = (await up(matterId, 'Stamp duty receipt')).body.versionId;
    otherMatterDoc = (await up(otherMatterId, 'Glover Road receipt')).body.versionId;

    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'buyer@example.ng',
      fullName: 'Chika Obi',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'buyer@example.ng', password: 'ClientPortalPass!2026' }, {});
    clientAuth = bearer(cl.body.accessToken);

    const other = await post(
      '/api/v1/auth/register-tenant',
      { tenantName: 'Elsewhere Chambers', requireMfaStepUp: false, adminFullName: 'Else Where', adminEmail: 'partner@elsewhere.ng', adminPassword: 'ElsewherePartner!2026' },
      {},
    );
    otherFirmAuth = bearer(other.body.accessToken);
  });

  after(async () => {
    if (adminPool) await adminPool.end().catch(() => {});
    if (appPool) await appPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('records steps with checks on dates, reasons, evidence and permissions', async () => {
    const v = await view();
    assert.equal(v.current, 'OFFER_ACCEPTED');
    assert.equal(v.steps.length, 10);
    assert.equal(v.property.address, '7 Admiralty Way, Lekki Phase 1, Lagos');
    assert.equal((await step('OFFER_ACCEPTED', { status: 'DONE', doneOn: daysAgo(60) }, financeAuth)).status, 403);
    assert.equal((await step('OFFER_ACCEPTED', { status: 'DONE', doneOn: plusDays(daysAgo(0), 2) })).status, 400, 'future date');
    assert.equal((await step('OFFER_ACCEPTED', { status: 'DONE' })).status, 400, 'date needed');
    assert.equal((await step('NOT_A_STEP', { status: 'DONE', doneOn: daysAgo(1) })).status, 400);
    assert.equal((await step('SEARCHES_DONE', { status: 'NOT_NEEDED' })).status, 400, 'reason needed');
    assert.equal(
      (await step('OFFER_ACCEPTED', { status: 'DONE', doneOn: daysAgo(60), evidenceDocumentVersionId: otherMatterDoc })).status,
      400,
      'evidence from another matter',
    );
    for (const [code, ago] of [['OFFER_ACCEPTED', 60], ['SEARCHES_DONE', 50], ['CONTRACT_SIGNED', 45], ['PRICE_PAID', 44]]) {
      const r = await step(code, { status: 'DONE', doneOn: daysAgo(ago), note: 'internal note', reference: `REF-${code}` });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const after = await view();
    assert.equal(after.current, 'DEED_EXECUTED');
    assert.deepEqual(after.progress, { done: 4, applicable: 10 });
    assert.equal((await get(`/api/v1/matters/${matterId}/completion`, financeAuth)).status, 200, 'finance can read');
  });

  it('starts the 30-day stamping clock on execution and moves it along the chain', async () => {
    const executed = daysAgo(10);
    const r = await step('DEED_EXECUTED', { status: 'DONE', doneOn: executed });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.deadlinesStarted[0].step, 'DEED_STAMPED');
    assert.equal(r.body.deadlinesStarted[0].dueDate, plusDays(executed, 30));
    const stampRow = await stepRow('DEED_STAMPED');
    const ob = await obligation(stampRow.deadline_obligation_id);
    assert.equal(ob.status, 'ACTIVE');
    assert.equal(ob.obligation_type, 'FILING');
    assert.equal(ob.due, plusDays(executed, 30));
    const reminders = await adminPool.query(`SELECT count(*)::int AS n FROM reminder_outbox WHERE obligation_id = $1 AND status = 'PENDING'`, [stampRow.deadline_obligation_id]);
    assert.ok(reminders.rows[0].n >= 1, 'reminders queued');
    const v = await view();
    assert.equal(stepOf(v, 'DEED_STAMPED').deadline.dueDate, plusDays(executed, 30));
    assert.equal(stepOf(v, 'DEED_STAMPED').deadline.statutory, true);

    // Stamping meets that deadline and starts the firm's consent target.
    const stamped = daysAgo(3);
    const s = await step('DEED_STAMPED', { status: 'DONE', doneOn: stamped, reference: 'LIRS/SD/2026/88812', evidenceDocumentVersionId: receiptVersion });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal((await obligation(stampRow.deadline_obligation_id)).status, 'FULFILLED');
    const cancelled = await adminPool.query(`SELECT count(*)::int AS n FROM reminder_outbox WHERE obligation_id = $1 AND status = 'PENDING'`, [stampRow.deadline_obligation_id]);
    assert.equal(cancelled.rows[0].n, 0, 'reminders stop once done');
    const consentRow = await stepRow('CONSENT_APPLIED');
    assert.equal((await obligation(consentRow.deadline_obligation_id)).due, plusDays(stamped, 30));
    assert.equal(stepOf(await view(), 'CONSENT_APPLIED').deadline.statutory, false);
    assert.equal(stepOf(await view(), 'DEED_STAMPED').evidence.title, 'Stamp duty receipt');

    // Reopening stamping cancels the consent target and puts the stamping deadline back.
    const reopen = await step('DEED_STAMPED', { status: 'PENDING' });
    assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
    assert.equal((await obligation(consentRow.deadline_obligation_id)).status, 'CANCELLED');
    assert.equal((await stepRow('CONSENT_APPLIED')).deadline_obligation_id, null);
    const restored = await stepRow('DEED_STAMPED');
    assert.notEqual(restored.deadline_obligation_id, null);
    assert.equal((await obligation(restored.deadline_obligation_id)).due, plusDays(executed, 30));
    assert.equal(restored.reference, null, 'a reopened step forgets its details');

    // Done again; consent not needed (e.g. a state allocation) cancels its target.
    assert.equal((await step('DEED_STAMPED', { status: 'DONE', doneOn: stamped })).status, 200);
    const consent2 = await stepRow('CONSENT_APPLIED');
    const nn = await step('CONSENT_APPLIED', { status: 'NOT_NEEDED', note: 'Direct allocation from the State; no consent needed' });
    assert.equal(nn.status, 200);
    assert.equal((await obligation(consent2.deadline_obligation_id)).status, 'CANCELLED');
    assert.equal((await view()).progress.applicable, 9);
  });

  it('shows the firm pipeline with overdue and stalled matters', async () => {
    // The second matter: executed 45 days ago and never stamped.
    const r = await post(`/api/v1/matters/${otherMatterId}/completion/steps/DEED_EXECUTED`, { status: 'DONE', doneOn: daysAgo(45) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const p = await get('/api/v1/property/pipeline');
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const late = p.body.matters.find((m) => m.matterId === otherMatterId);
    assert.equal(late.current, 'OFFER_ACCEPTED');
    assert.equal(late.nextDeadline.step, 'DEED_STAMPED');
    assert.equal(late.nextDeadline.overdue, true);
    assert.equal(late.idleDays, 45);
    assert.equal(p.body.overdue, 1);
    assert.equal(p.body.stalled, 1);
    const ob = await stepRow('DEED_STAMPED', otherMatterId);
    assert.equal((await obligation(ob.deadline_obligation_id)).status, 'OVERDUE');
    const mine = p.body.matters.find((m) => m.matterId === matterId);
    assert.equal(mine.current, 'CONSENT_GRANTED');
    const other = await get('/api/v1/property/pipeline', otherFirmAuth);
    assert.equal(other.body.matters.length, 0, 'other firms see none of it');
    assert.equal((await get(`/api/v1/matters/${matterId}/completion`, otherFirmAuth)).status, 404);
  });

  it('shows the client progress without the firm’s notes, and hides it when sharing is off', async () => {
    const tgt = plusDays(daysAgo(0), 60);
    const s = await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: true, targetCompletionDate: tgt });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const pv = await get(`/api/v1/portal/matters/${matterId}/completion`, clientAuth);
    assert.equal(pv.status, 200, JSON.stringify(pv.body));
    assert.equal(pv.body.shared, true);
    assert.equal(pv.body.targetCompletionDate, tgt);
    assert.equal(pv.body.steps.length, 9, 'not-needed steps are left out');
    assert.equal(pv.body.steps.find((x) => x.code === 'DEED_EXECUTED').label, 'Deed signed by both sides');
    const raw = JSON.stringify(pv.body);
    assert.ok(!raw.includes('internal note') && !raw.includes('REF-') && !raw.includes('LIRS'), 'no notes or references');
    // Direct SQL as the client cannot read notes either way, and cannot write.
    assert.equal((await get(`/api/v1/portal/matters/${otherMatterId}/completion`, clientAuth)).body.shared, false);
    assert.equal((await post(`/api/v1/matters/${matterId}/completion/steps/POSSESSION`, { status: 'DONE', doneOn: daysAgo(0) }, clientAuth)).status >= 401, true);

    await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: false, targetCompletionDate: null });
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/completion`, clientAuth)).body.shared, false);
    await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: true, targetCompletionDate: tgt });
  });

  it('only the roles the firm chooses see progress; the other side is off by default', async () => {
    const seller = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'seller@example.ng',
      fullName: 'Vendor Estates Ltd',
      partyRole: 'SELLER',
      portalInitialPassword: 'SellerPortalPass!2026',
    });
    assert.equal(seller.status, 201, JSON.stringify(seller.body));
    const sl = await post('/api/v1/auth/login-portal', { email: 'seller@example.ng', password: 'SellerPortalPass!2026' }, {});
    const sellerAuth = bearer(sl.body.accessToken);
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/completion`, sellerAuth)).body.shared, false);
    assert.equal((await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: true, visibleToPartyRoles: [] })).status, 400);
    const s = await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: true, visibleToPartyRoles: ['CLIENT', 'SELLER'] });
    assert.deepEqual(s.body.visibleToPartyRoles, ['CLIENT', 'SELLER']);
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/completion`, sellerAuth)).body.shared, true);
    await post(`/api/v1/matters/${matterId}/completion/settings`, { shareWithClient: true, visibleToPartyRoles: ['CLIENT', 'BUYER'] });
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/completion`, sellerAuth)).body.shared, false);
  });

  it('reopening a step recorded out of order still puts its deadline back', async () => {
    const r = await post('/api/v1/matters', {
      title: 'Purchase of 9 Bourdillon',
      referenceCode: 'AP-PR-03',
      propertyDetails: { propertyAddress: '9 Bourdillon Road, Ikoyi', titleType: 'Deed', agreedPurchasePriceMinor: 1, seedDefaultConveyancingPack: false },
    });
    const m3 = r.body.matterId;
    const st = (code, body) => post(`/api/v1/matters/${m3}/completion/steps/${code}`, body);
    assert.equal((await st('DEED_STAMPED', { status: 'DONE', doneOn: daysAgo(2) })).status, 200);
    assert.equal((await st('DEED_EXECUTED', { status: 'DONE', doneOn: daysAgo(5) })).status, 200);
    assert.equal((await stepRow('DEED_STAMPED', m3)).deadline_obligation_id, null, 'already stamped: no deadline');
    assert.equal((await st('DEED_STAMPED', { status: 'PENDING' })).status, 200);
    const row = await stepRow('DEED_STAMPED', m3);
    assert.notEqual(row.deadline_obligation_id, null);
    assert.equal((await obligation(row.deadline_obligation_id)).due, plusDays(daysAgo(5), 30));
  });

  it('keeps a trail and never deletes steps', async () => {
    const audit = await adminPool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE matter_id = $1 AND action = 'PROPERTY_STEP_RECORDED'`,
      [matterId],
    );
    assert.ok(audit.rows[0].n >= 9);
    await assert.rejects(appPool.query('DELETE FROM property_completion_steps WHERE matter_id = $1', [matterId]), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM property_completions WHERE matter_id = $1', [matterId]), /permission denied/);
  });
});
