// CAC secretarial: companies on matters, statutory registers that keep their
// history, filings as obligations with reminders, the firm calendar, the
// client's view, and isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool } from '../../packages/db/dist/index.js';
import { addMonthsToIso } from '../../packages/contracts/dist/index.js';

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
const THIS_YEAR = Number(lagosToday().slice(0, 4));

describe('LegalOS CAC secretarial', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, financeAuth, clientAuth, otherFirmAuth;
  let matterId, otherMatterId, entityId, formVersion, otherMatterDoc;
  let lastAgm;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const patch = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'PATCH', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const base = () => `/api/v1/matters/${matterId}/cac`;
  const company = async () => (await get(base())).body.entities.find((e) => e.id === entityId);
  const obligation = async (id) =>
    (
      await adminPool.query(
        `SELECT status, title, obligation_type, to_char(due_date AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS due FROM obligations WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const filingRow = async (id) => (await adminPool.query('SELECT * FROM cac_filings WHERE id = $1', [id])).rows[0];
  const pendingReminders = async (obId) =>
    (await adminPool.query(`SELECT count(*)::int AS n FROM reminder_outbox WHERE obligation_id = $1 AND status = 'PENDING'`, [obId])).rows[0].n;

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-cac-'));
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
        tenantName: 'Bello Corporate Counsel',
        requireMfaStepUp: false,
        adminFullName: 'Amina Bello',
        adminEmail: 'amina@bellocorporate.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'accounts@bellocorporate.ng',
      fullName: 'Tobi Accounts',
      password: 'InvitedStaffPass!2026',
      staffRole: 'FINANCE',
    });
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email: 'accounts@bellocorporate.ng', password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    financeAuth = bearer(login.body.accessToken);

    assert.equal((await post('/api/v1/auth/tenant/modules', { module: 'COMPLIANCE' })).status, 201);
    const m = await post('/api/v1/matters', { title: 'Okoro Farms: company secretarial', referenceCode: 'BC-CS-01', module: 'COMPLIANCE' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;
    const m2 = await post('/api/v1/matters', { title: 'Delta Logistics: company secretarial', referenceCode: 'BC-CS-02', module: 'COMPLIANCE' });
    otherMatterId = m2.body.matterId;

    const up = (mid, title) =>
      post(`/api/v1/matters/${mid}/documents`, {
        title,
        fileName: 'form.txt',
        mimeType: 'text/plain',
        category: 'OTHER',
        contentBase64: Buffer.from(title).toString('base64'),
      });
    const f = await up(matterId, 'Annual return acknowledgement');
    assert.equal(f.status, 201, JSON.stringify(f.body));
    formVersion = f.body.versionId;
    otherMatterDoc = (await up(otherMatterId, 'Delta form')).body.versionId;

    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'chief@okorofarms.ng',
      fullName: 'Emeka Okoro',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'chief@okorofarms.ng', password: 'ClientPortalPass!2026' }, {});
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

  it('adds a company and schedules its next annual return and AGM as obligations', async () => {
    lastAgm = daysAgo(100);
    const body = {
      entityType: 'PRIVATE_COMPANY',
      name: 'Okoro Farms Ltd',
      registrationNumber: 'RC 1234567',
      registeredOn: '2019-03-04',
      registeredAddress: '12 Allen Avenue, Ikeja, Lagos',
      lastAgmOn: lastAgm,
      lastAnnualReturnYear: THIS_YEAR - 1,
    };
    assert.equal((await post(`${base()}/entities`, body, financeAuth)).status, 403, 'finance cannot add');
    assert.equal((await post(`${base()}/entities`, { ...body, registeredOn: plusDays(lagosToday(), 3) })).status, 400, 'future registration');
    assert.equal((await post(`${base()}/entities`, { ...body, lastAgmOn: '2018-01-01' })).status, 400, 'AGM before registration');
    assert.equal((await post(`${base()}/entities`, { ...body, registrationNumber: 'RC12A' })).status, 400);
    const r = await post(`${base()}/entities`, body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    entityId = r.body.id;
    assert.deepEqual(
      r.body.scheduled.map((s) => s.dueDate),
      [`${THIS_YEAR}-03-04`, addMonthsToIso(lastAgm, 15)],
    );
    const dup = await post(`/api/v1/matters/${otherMatterId}/cac/entities`, { ...body, registrationNumber: '1234567' });
    assert.equal(dup.status, 409, 'same RC number twice in the firm');

    const c = await company();
    assert.equal(c.registrationNumber, 'RC 1234567');
    const ar = c.filings.find((f) => f.filingType === 'ANNUAL_RETURN');
    assert.equal(ar.periodYear, THIS_YEAR);
    assert.equal(ar.overdue, ar.dueDate < lagosToday());
    const row = await filingRow(ar.id);
    const ob = await obligation(row.obligation_id);
    assert.equal(ob.obligation_type, 'FILING');
    assert.equal(ob.due, ar.dueDate);
    assert.match(ob.title, /Annual return .* Okoro Farms Ltd/);
    const agmRow = await filingRow(c.filings.find((f) => f.filingType === 'AGM').id);
    assert.ok((await pendingReminders(agmRow.obligation_id)) >= 1, 'AGM reminders queued');
    assert.equal((await get(base(), financeAuth)).status, 200, 'finance can read');
  });

  it('keeps the registers: first officers need no filing, later changes do, and history is fixed', async () => {
    const people = (b) => post(`${base()}/entities/${entityId}/people`, b);
    const first = await people({ role: 'DIRECTOR', fullName: 'Emeka Okoro', appointedOn: '2019-03-04', nationality: 'Nigerian' });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.filing, null, 'filed with the incorporation');
    assert.equal((await people({ role: 'SHAREHOLDER', fullName: 'Emeka Okoro', appointedOn: '2019-03-04' })).status, 400, 'how many shares');
    assert.equal((await people({ role: 'TRUSTEE', fullName: 'Ada Okoro', appointedOn: '2020-01-01' })).status, 400, 'no trustees on a company');
    assert.equal((await people({ role: 'DIRECTOR', fullName: 'Ada Okoro', appointedOn: '2018-01-01' })).status, 400, 'before registration');
    assert.equal(
      (await people({ role: 'SHAREHOLDER', fullName: 'Emeka Okoro', appointedOn: '2019-03-04', sharesHeld: 900_000 })).status,
      201,
    );
    assert.equal((await people({ role: 'SECRETARY', fullName: 'Bello Corporate Services', appointedOn: '2019-03-04' })).status, 201);
    assert.equal((await people({ role: 'SECRETARY', fullName: 'Someone Else', appointedOn: '2020-01-01' })).status, 409, 'one secretary');

    // Only director cannot leave until a replacement is on the register.
    const cease = (id, b) => post(`${base()}/entities/${entityId}/people/${id}/cease`, b);
    assert.equal((await cease(first.body.id, { ceasedOn: daysAgo(1), reason: 'Resigned' })).status, 409);

    const appointed = daysAgo(5);
    const ada = await people({ role: 'DIRECTOR', fullName: 'Ada Okoro', appointedOn: appointed });
    assert.equal(ada.status, 201);
    assert.equal(ada.body.filing.dueDate, plusDays(appointed, 14));
    assert.match(ada.body.filing.title, /Ada Okoro became director/);
    const psc = await people({ role: 'PSC', fullName: 'Emeka Okoro', appointedOn: daysAgo(4), controlNature: 'Holds 90% of shares', controlPercent: 90 });
    assert.equal(psc.status, 201, JSON.stringify(psc.body));
    assert.equal(psc.body.filing.dueDate, plusDays(daysAgo(4), 14));
    const allot = await people({ role: 'SHAREHOLDER', fullName: 'Ada Okoro', appointedOn: daysAgo(3), sharesHeld: 100_000, notifyCac: true });
    assert.equal(allot.body.filing.dueDate, plusDays(daysAgo(3), 15), '15 days for a return of allotment');

    const left = daysAgo(2);
    assert.equal((await cease(first.body.id, { ceasedOn: '2019-01-01', reason: 'Resigned' })).status, 400, 'before appointment');
    const c1 = await cease(first.body.id, { ceasedOn: left, reason: 'Resigned as director' });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.equal(c1.body.filing.dueDate, plusDays(left, 14));
    assert.equal((await cease(first.body.id, { ceasedOn: left, reason: 'Again' })).status, 409);

    const c = await company();
    const directors = c.people.filter((p) => p.role === 'DIRECTOR');
    assert.equal(directors.length, 2, 'ceased directors stay on the register');
    assert.equal(directors.find((p) => p.fullName === 'Emeka Okoro').ceasedOn, left);
    assert.equal(c.sharesIssued, 1_000_000);

    // The register cannot be rewritten, only added to; nothing is deleted.
    await assert.rejects(
      adminPool.query(`UPDATE cac_people SET full_name = 'Someone Else' WHERE id = $1`, [ada.body.id]),
      /CAC_REGISTER_HISTORY/,
    );
    await assert.rejects(
      adminPool.query(`UPDATE cac_people SET cease_reason = 'Rewritten' WHERE id = $1`, [first.body.id]),
      /CAC_REGISTER_HISTORY/,
    );
    await assert.rejects(appPool.query('DELETE FROM cac_people'), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM cac_filings'), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM cac_entities'), /permission denied/);
  });

  it('filing an annual return closes its obligation and schedules next year', async () => {
    const ar = (await company()).filings.find((f) => f.filingType === 'ANNUAL_RETURN' && f.periodYear === THIS_YEAR);
    const obId = (await filingRow(ar.id)).obligation_id;
    const upd = (id, b, h = auth) => patch(`${base()}/filings/${id}`, b, h);
    assert.equal((await upd(ar.id, { status: 'FILED' })).status, 400, 'date needed');
    assert.equal((await upd(ar.id, { status: 'FILED', filedOn: plusDays(lagosToday(), 2) })).status, 400, 'future');
    assert.equal((await upd(ar.id, { status: 'NOT_NEEDED' })).status, 400, 'reason needed');
    assert.equal((await upd(ar.id, { status: 'FILED', filedOn: daysAgo(1), evidenceDocumentVersionId: otherMatterDoc })).status, 400);
    assert.equal((await upd(ar.id, { status: 'FILED', filedOn: daysAgo(1) }, financeAuth)).status, 403);
    const r = await upd(ar.id, { status: 'FILED', filedOn: daysAgo(1), cacReference: 'CAC-AR-778812', evidenceDocumentVersionId: formVersion, note: 'internal: paid by firm card' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.scheduled[0].dueDate, `${THIS_YEAR + 1}-03-04`);
    assert.equal((await obligation(obId)).status, 'FULFILLED');
    assert.equal(await pendingReminders(obId), 0, 'reminders stop once filed');
    const c = await company();
    const filed = c.filings.find((f) => f.id === ar.id);
    assert.equal(filed.status, 'FILED');
    assert.equal(filed.evidence.title, 'Annual return acknowledgement');
    assert.ok(c.filings.some((f) => f.filingType === 'ANNUAL_RETURN' && f.periodYear === THIS_YEAR + 1 && f.status === 'DUE'));

    // Reopening puts a fresh obligation back; a new due date moves it.
    const reopen = await upd(ar.id, { status: 'DUE' });
    assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
    const ob2 = (await filingRow(ar.id)).obligation_id;
    assert.notEqual(ob2, obId);
    assert.equal((await filingRow(ar.id)).cac_reference, null);
    const moved = plusDays(lagosToday(), 20);
    assert.equal((await upd(ar.id, { status: 'DUE', dueDate: moved })).status, 200);
    assert.equal((await obligation(ob2)).due, moved);
    assert.equal((await obligation(ob2)).status, 'ACTIVE');
    // Filing it again does not schedule a second copy of next year.
    const again = await upd(ar.id, { status: 'FILED', filedOn: daysAgo(0) });
    assert.equal(again.body.scheduled.length, 0);
    const yearly = await adminPool.query(`SELECT count(*)::int AS n FROM cac_filings WHERE entity_id = $1 AND filing_type = 'ANNUAL_RETURN'`, [entityId]);
    assert.equal(yearly.rows[0].n, 2);
  });

  it('address changes, AGM switch-off and switch-on, and other filings', async () => {
    const e = (b) => patch(`${base()}/entities/${entityId}`, b);
    assert.equal((await e({ registeredAddress: '4 Adeola Odeku Street, Victoria Island' })).status, 400, 'date of change needed');
    const moved = daysAgo(6);
    const r = await e({ registeredAddress: '4 Adeola Odeku Street, Victoria Island', addressChangedOn: moved });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.scheduled[0].dueDate, plusDays(moved, 14));
    assert.equal((await company()).registeredAddress, '4 Adeola Odeku Street, Victoria Island');

    const agm = (await company()).filings.find((f) => f.filingType === 'AGM' && f.status === 'DUE');
    const agmOb = (await filingRow(agm.id)).obligation_id;
    assert.equal((await e({ agmExempt: true })).status, 200);
    assert.equal((await filingRow(agm.id)).status, 'NOT_NEEDED');
    assert.equal((await obligation(agmOb)).status, 'CANCELLED');
    const on = await e({ agmExempt: false });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.scheduled[0].dueDate, addMonthsToIso(lastAgm, 15));
    assert.equal((await filingRow(agm.id)).status, 'DUE', 'the same AGM is owed again');

    assert.equal((await post(`${base()}/entities/${entityId}/filings`, { filingType: 'ANNUAL_RETURN', dueDate: plusDays(lagosToday(), 5) })).status, 400);
    const other = await post(`${base()}/entities/${entityId}/filings`, {
      filingType: 'OTHER',
      title: 'Increase of share capital',
      dueDate: plusDays(lagosToday(), 10),
    });
    assert.equal(other.status, 201, JSON.stringify(other.body));
  });

  it('shows the firm calendar, and nothing to another firm', async () => {
    const o = await get('/api/v1/cac/overview');
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const ent = o.body.entities.find((x) => x.id === entityId);
    assert.equal(ent.matterReference, 'BC-CS-01');
    assert.ok(ent.nextFiling);
    assert.ok(o.body.upcoming.length >= 4);
    assert.ok(o.body.upcoming.every((f) => f.status === 'DUE'));
    assert.equal(o.body.overdue, o.body.upcoming.filter((f) => f.dueDate < lagosToday()).length);

    const x = await get('/api/v1/cac/overview', otherFirmAuth);
    assert.equal(x.body.entities.length, 0);
    assert.equal(x.body.upcoming.length, 0);
    assert.equal((await get(base(), otherFirmAuth)).status, 404);
    assert.equal((await post(`${base()}/entities/${entityId}/people`, { role: 'DIRECTOR', fullName: 'Intruder', appointedOn: daysAgo(1) }, otherFirmAuth)).status, 404);
    assert.equal((await patch(`${base()}/entities/${entityId}`, { shareWithClient: false }, otherFirmAuth)).status, 404);
  });

  it('shows the client their filings without notes or references, only when shared', async () => {
    const pv = await get(`/api/v1/portal/matters/${matterId}/cac`, clientAuth);
    assert.equal(pv.status, 200, JSON.stringify(pv.body));
    assert.equal(pv.body.entities.length, 1);
    const raw = JSON.stringify(pv.body);
    assert.ok(!raw.includes('internal') && !raw.includes('CAC-AR-778812'), 'no notes or CAC references');
    assert.ok(pv.body.entities[0].filings.every((f) => f.status !== 'NOT_NEEDED'));
    assert.equal((await get(`/api/v1/portal/matters/${otherMatterId}/cac`, clientAuth)).body.entities.length, 0);
    // The register itself is not open to the portal at all.
    assert.equal((await post(`${base()}/entities/${entityId}/filings`, { filingType: 'OTHER', dueDate: daysAgo(0) }, clientAuth)).status >= 401, true);

    await patch(`${base()}/entities/${entityId}`, { shareWithClient: false });
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/cac`, clientAuth)).body.entities.length, 0);
    await patch(`${base()}/entities/${entityId}`, { shareWithClient: true });
  });

  it('a company struck off owes nothing more, and every change is in the trail', async () => {
    const r = await post(`/api/v1/matters/${otherMatterId}/cac/entities`, {
      entityType: 'BUSINESS_NAME',
      name: 'Delta Haulage',
      registrationNumber: 'BN 3456789',
      registeredOn: '2021-08-15',
      registeredAddress: '5 Warri Road, Sapele',
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.scheduled.length, 1, 'a business name holds no AGM');
    const bn = `/api/v1/matters/${otherMatterId}/cac/entities/${r.body.id}`;
    assert.equal((await post(`${bn}/people`, { role: 'DIRECTOR', fullName: 'X Y', appointedOn: '2022-01-01' })).status, 400);
    assert.equal((await patch(bn, { agmExempt: false })).status, 400);
    assert.equal((await patch(bn, { status: 'STRUCK_OFF' })).status, 200);
    const open = await adminPool.query(`SELECT count(*)::int AS n FROM cac_filings WHERE entity_id = $1 AND status = 'DUE'`, [r.body.id]);
    assert.equal(open.rows[0].n, 0);

    const audit = await adminPool.query(
      `SELECT action, count(*)::int AS n FROM audit_events WHERE action LIKE 'CAC_%' GROUP BY action`,
    );
    const by = Object.fromEntries(audit.rows.map((a) => [a.action, a.n]));
    assert.ok(by.CAC_ENTITY_ADDED >= 2 && by.CAC_REGISTER_ENTRY_ADDED >= 6 && by.CAC_REGISTER_ENTRY_CEASED >= 1 && by.CAC_FILING_UPDATED >= 3);
  });
});
