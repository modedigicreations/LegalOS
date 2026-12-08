// Compliance: conflict checks across the whole firm (with restricted matters
// masked), final decisions, the gate on opening matters, client due diligence
// with separate approval for high-risk clients, cash over the legal limit, and
// isolation between firms.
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
const NAIRA = 100;

describe('LegalOS compliance and conflict check', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, partnerAuth, lawyerAuth, financeAuth, otherFirmAuth;
  let matterId, restrictedId, otherMatterDoc, idDoc, emekaPartyId, restrictedPartyId, counterpartyId;
  let declinedCheckId, waivedCheckId, accountId;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const check = (names, headers = lawyerAuth, extra = {}) =>
    post('/api/v1/compliance/conflict-checks', { description: 'New instruction', names, ...extra }, headers);

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-compliance-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const boot = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await boot.query('CREATE DATABASE legalos');
    await boot.end();
    process.env.REMINDER_SWEEP_INTERVAL_MS = '0';
    process.env.CONTRACT_SWEEP_INTERVAL_MS = '0';
    process.env.CLIENT_UPDATE_SWEEP_INTERVAL_MS = '0';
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
      { tenantName: 'Adeyemi Legal', requireMfaStepUp: false, adminFullName: 'Kemi Adeyemi', adminEmail: 'kemi@adeyemilegal.ng', adminPassword: 'ManagingPartnerPass!2026' },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    const staff = async (email, fullName, staffRole) => {
      const inv = await post('/api/v1/auth/staff/invite', { email, fullName, password: 'InvitedStaffPass!2026', staffRole });
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      const login = await post(
        '/api/v1/auth/login-workspace',
        { email, password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
        {},
      );
      return bearer(login.body.accessToken);
    };
    partnerAuth = await staff('tunde@adeyemilegal.ng', 'Tunde Partner', 'PARTNER');
    lawyerAuth = await staff('ifeoma@adeyemilegal.ng', 'Ifeoma Lawyer', 'LAWYER');
    financeAuth = await staff('accounts@adeyemilegal.ng', 'Sola Accounts', 'FINANCE');

    const m = await post('/api/v1/matters', { title: 'Okoro: purchase of Plot 7', referenceCode: 'AL-PR-01', module: 'PROPERTY' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;
    const party = (mid, body) => post(`/api/v1/matters/${mid}/parties`, { portalAccessEnabled: false, ...body });
    const emeka = await party(matterId, { email: 'emeka@okoro.ng', fullName: 'Chief Emeka Okoro', partyRole: 'CLIENT' });
    assert.equal(emeka.status, 201, JSON.stringify(emeka.body));
    emekaPartyId = emeka.body.partyId ?? emeka.body.id;
    const cp = await party(matterId, { email: 'legal@lekki.ng', fullName: 'Bisi Adewale', organizationName: 'Lekki Estates Limited', partyRole: 'COUNTERPARTY' });
    assert.equal(cp.status, 201, JSON.stringify(cp.body));
    counterpartyId = cp.body.partyId ?? cp.body.id;

    const r = await post('/api/v1/matters', { title: 'Confidential: Folake Adebayo-Smith estate', referenceCode: 'AL-SECRET-9', module: 'PROPERTY', isRestricted: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    restrictedId = r.body.matterId;
    const fp = await party(restrictedId, { email: 'folake@example.ng', fullName: 'Folake Adebayo-Smith', partyRole: 'CLIENT' });
    restrictedPartyId = fp.body.partyId ?? fp.body.id;

    const up = (mid, title) =>
      post(`/api/v1/matters/${mid}/documents`, {
        title,
        fileName: 'id.txt',
        mimeType: 'text/plain',
        category: 'OTHER',
        contentBase64: Buffer.from(title).toString('base64'),
      });
    idDoc = (await up(matterId, 'NIN slip: Emeka Okoro')).body.versionId;
    otherMatterDoc = (await up(restrictedId, 'Estate papers')).body.versionId;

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

  it('finds names across the firm and flags acting against our own side', async () => {
    assert.equal((await check([{ name: 'Lekki Estates', side: 'CLIENT' }], financeAuth)).status, 403, 'finance cannot search');
    assert.equal((await check([])).status, 400);

    const c = await check([{ name: 'Lekki Estates Ltd', side: 'CLIENT' }]);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.status, 'PENDING');
    const hit = c.body.hits.find((h) => h.source === 'PARTY_COUNTERPARTY');
    assert.ok(hit, JSON.stringify(c.body.hits));
    assert.equal(hit.strength, 'EXACT');
    assert.equal(hit.adverse, true, 'we were against them; now they want us');
    assert.equal(hit.matter.reference, 'AL-PR-01');
    assert.equal(c.body.adverseCount >= 1, true);
    assert.equal(c.body.canDecide, false, 'a lawyer cannot decide');

    const spelt = await check([{ name: 'Emeka Okorro', side: 'OTHER_SIDE' }]);
    const h2 = spelt.body.hits.find((h) => h.source === 'PARTY_CLIENT');
    assert.equal(h2.strength, 'STRONG');
    assert.equal(h2.adverse, true, 'acting against our own client');

    const none = await check([{ name: 'Zainab Mohammed-Tanko', side: 'CLIENT' }]);
    assert.equal(none.body.status, 'CLEAR', 'no matches is cleared automatically');
    assert.equal(none.body.hitCount, 0);
  });

  it('masks hits in restricted matters from people who cannot open them', async () => {
    const c = await check([{ name: 'Folake Adebayo Smith', side: 'OTHER_SIDE' }]);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.hits.length, 0, 'lawyer sees no details');
    assert.equal(c.body.hiddenHits.length, 1);
    assert.equal(c.body.hiddenHits[0].adverse, true);
    const text = JSON.stringify(c.body);
    assert.ok(!text.includes('AL-SECRET-9') && !text.includes('Confidential') && !text.includes(restrictedId), 'nothing identifies the matter');

    const asMp = await get(`/api/v1/compliance/conflict-checks/${c.body.id}`);
    assert.equal(asMp.body.hits.length, 1);
    assert.equal(asMp.body.hits[0].matter.reference, 'AL-SECRET-9');
    assert.equal(asMp.body.hiddenHits.length, 0);

    // A partner who cannot see the restricted hit cannot clear it, but can decline.
    const blocked = await post(`/api/v1/compliance/conflict-checks/${c.body.id}/decision`, { decision: 'CLEAR' }, partnerAuth);
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    const declined = await post(
      `/api/v1/compliance/conflict-checks/${c.body.id}/decision`,
      { decision: 'DECLINED', note: 'We act for the estate; cannot act against Mrs Adebayo-Smith.' },
      partnerAuth,
    );
    assert.equal(declined.status, 200, JSON.stringify(declined.body));
    declinedCheckId = c.body.id;
  });

  it('decisions need the right person, a reason, and are final', async () => {
    const c = await check([{ name: 'Lekki Estates Limited', side: 'CLIENT' }]);
    const decide = (body, h = partnerAuth) => post(`/api/v1/compliance/conflict-checks/${c.body.id}/decision`, body, h);
    assert.equal((await decide({ decision: 'WAIVED', note: 'ok' }, lawyerAuth)).status, 403);
    assert.equal((await decide({ decision: 'WAIVED' })).status, 400, 'waiver needs a note');
    const w = await decide({ decision: 'WAIVED', note: 'Both sides consented in writing on 2 Dec; matter is unrelated.' });
    assert.equal(w.status, 200, JSON.stringify(w.body));
    assert.equal(w.body.status, 'WAIVED');
    assert.equal(w.body.decidedBy, 'Tunde Partner');
    assert.equal((await decide({ decision: 'CLEAR' })).status, 409, 'final');
    waivedCheckId = c.body.id;

    await assert.rejects(adminPool.query(`UPDATE conflict_checks SET status = 'CLEAR' WHERE id = $1`, [c.body.id]), /CONFLICT_CHECK_DECIDED/);
    await assert.rejects(adminPool.query(`UPDATE conflict_checks SET hit_count = 0 WHERE id = $1`, [c.body.id]), /CONFLICT_CHECK_FIXED/);
    await assert.rejects(appPool.query('DELETE FROM conflict_checks'), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM conflict_check_hits'), /permission denied/);
    await assert.rejects(appPool.query('UPDATE conflict_check_hits SET adverse = false'), /permission denied/);
  });

  it('a declined enquiry is found by later searches', async () => {
    const c = await check([{ name: 'Mrs Folake Adebayo-Smith', side: 'CLIENT' }], partnerAuth);
    const declined = c.body.hits.find((h) => h.source === 'DECLINED_ENQUIRY');
    assert.ok(declined, JSON.stringify(c.body));
    assert.equal(declined.matter, null);
  });

  it('can require a cleared, recent, unused check before a matter is opened', async () => {
    const settings = {
      requireConflictCheck: true,
      cashLimitIndividualMinor: 5_000_000 * NAIRA,
      cashLimitCompanyMinor: 10_000_000 * NAIRA,
      cddReviewMonthsHigh: 12,
      cddReviewMonthsStandard: 36,
    };
    assert.equal((await post('/api/v1/compliance/settings', settings, lawyerAuth)).status, 403);
    assert.equal((await post('/api/v1/compliance/settings', { ...settings, cashLimitCompanyMinor: 1 })).status, 400);
    assert.equal((await post('/api/v1/compliance/settings', settings)).status, 200);

    const open = (body) => post('/api/v1/matters', { title: 'Lekki Estates: lease', module: 'PROPERTY', ...body });
    const none = await open({ referenceCode: 'AL-PR-02' });
    assert.equal(none.status, 409, JSON.stringify(none.body));
    assert.match(none.body.message, /CONFLICT_CHECK_REQUIRED/);
    const pending = await check([{ name: 'Lekki Estates', side: 'CLIENT' }]);
    assert.equal((await open({ referenceCode: 'AL-PR-02', conflictCheckId: pending.body.id })).status, 409, 'not decided');
    assert.equal((await open({ referenceCode: 'AL-PR-02', conflictCheckId: declinedCheckId })).status, 409, 'declined');

    const ok = await open({ referenceCode: 'AL-PR-02', conflictCheckId: waivedCheckId });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const row = (await adminPool.query('SELECT used_for_matter_id FROM conflict_checks WHERE id = $1', [waivedCheckId])).rows[0];
    assert.equal(row.used_for_matter_id, ok.body.matterId);
    assert.equal((await open({ referenceCode: 'AL-PR-03', conflictCheckId: waivedCheckId })).status, 409, 'used once');

    const fresh = await check([{ name: 'Nobody Matches Here Ever', side: 'CLIENT' }]);
    assert.equal(fresh.body.status, 'CLEAR');
    const listed = (await get('/api/v1/compliance/conflict-checks', lawyerAuth)).body.checks.find((x) => x.id === fresh.body.id);
    assert.equal(listed.usable, true);
    const client = await adminPool.connect();
    try {
      await client.query(`SET session_replication_role = replica`);
      await client.query(`UPDATE conflict_checks SET created_at = now() - interval '91 days' WHERE id = $1`, [fresh.body.id]);
    } finally {
      await client.query(`SET session_replication_role = origin`);
      client.release();
    }
    const stale = await open({ referenceCode: 'AL-PR-04', conflictCheckId: fresh.body.id });
    assert.equal(stale.status, 409);
    assert.match(stale.body.message, /90 days/);

    const theirs = await post(
      '/api/v1/matters',
      { title: 'x matter', referenceCode: 'EW-1', module: 'PROPERTY', conflictCheckId: (await check([{ name: 'Another Clean Name', side: 'CLIENT' }])).body.id },
      otherFirmAuth,
    );
    assert.equal(theirs.status, 400, 'another firm cannot use our check');

    assert.equal((await post('/api/v1/compliance/settings', { ...settings, requireConflictCheck: false })).status, 200);
  });

  it('records client due diligence, with high-risk clients approved by someone else', async () => {
    const cdd = (body, h = lawyerAuth, pid = emekaPartyId, mid = matterId) => post(`/api/v1/matters/${mid}/parties/${pid}/cdd`, body, h);
    const base = { clientType: 'INDIVIDUAL', idType: 'NIN', idNumberLast4: '4821', verifiedOn: lagosToday(), risk: 'LOW', idDocumentVersionId: idDoc };
    assert.equal((await cdd(base, financeAuth)).status, 403);
    assert.equal((await cdd({ ...base, idNumberLast4: '12345678901' })).status, 400, 'no full ID numbers');
    assert.equal((await cdd({ ...base, idDocumentVersionId: otherMatterDoc })).status, 400, 'ID from another matter');
    assert.equal((await cdd({ ...base, verifiedOn: '2999-01-01' })).status, 400);
    assert.equal((await cdd({ ...base, clientType: 'COMPANY' })).status, 400, 'owners needed');
    const low = await cdd(base);
    assert.equal(low.status, 201, JSON.stringify(low.body));
    assert.equal(low.body.needsApproval, false);
    assert.equal(low.body.reviewDue.slice(0, 4), String(Number(lagosToday().slice(0, 4)) + 3));
    let view = (await get(`/api/v1/matters/${matterId}/compliance`, lawyerAuth)).body;
    const p = view.parties.find((x) => x.partyId === emekaPartyId);
    assert.equal(p.cdd.status, 'CURRENT');
    assert.equal(p.cdd.idLast4, '4821');
    assert.equal(p.cdd.idDocument.title, 'NIN slip: Emeka Okoro');

    const high = { ...base, risk: 'HIGH', pep: true, pepNote: 'Former commissioner for works', sourceOfFunds: 'Sale of family land, deed on file' };
    assert.equal((await cdd({ ...high, risk: 'MEDIUM' })).status, 400, 'a PEP is high risk');
    const h = await cdd(high, auth);
    assert.equal(h.status, 201, JSON.stringify(h.body));
    assert.equal(h.body.needsApproval, true);
    view = (await get(`/api/v1/matters/${matterId}/compliance`)).body;
    assert.equal(view.parties.find((x) => x.partyId === emekaPartyId).cdd.status, 'AWAITING_APPROVAL');
    const approve = (hdr) => post(`/api/v1/matters/${matterId}/cdd/${h.body.id}/approve`, {}, hdr);
    assert.equal((await approve(lawyerAuth)).status, 403, 'no permission');
    assert.equal((await approve(auth)).status, 403, 'not the recorder');
    assert.equal((await approve(partnerAuth)).status, 200);
    assert.equal((await approve(partnerAuth)).status, 409);
    view = (await get(`/api/v1/matters/${matterId}/compliance`)).body;
    const now = view.parties.find((x) => x.partyId === emekaPartyId);
    assert.equal(now.cdd.status, 'CURRENT');
    assert.equal(now.cdd.approvedBy, 'Tunde Partner');
    assert.equal(now.history.length, 1, 'earlier record kept');

    await assert.rejects(adminPool.query(`UPDATE cdd_records SET risk = 'LOW' WHERE id = $1`, [h.body.id]), /CDD_RECORD_FIXED/);
    await assert.rejects(appPool.query('DELETE FROM cdd_records'), /permission denied/);

    // Restricted matter: the lawyer cannot record or see it, and the firm overview hides it from them.
    assert.equal((await cdd(base, lawyerAuth, restrictedPartyId, restrictedId)).status, 404);
    const r = await cdd({ ...base, idDocumentVersionId: otherMatterDoc, risk: 'HIGH', sourceOfFunds: 'Inheritance from estate' }, auth, restrictedPartyId, restrictedId);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const mine = (await get('/api/v1/compliance/overview', lawyerAuth)).body;
    assert.ok(!JSON.stringify(mine).includes('Folake'), 'restricted client not in lawyer overview');
    const mp = (await get('/api/v1/compliance/overview')).body;
    assert.ok(mp.highRisk.some((x) => x.client.includes('Folake')));
    assert.ok(mp.cddGaps.some((g) => g.matterReference === 'AL-SECRET-9' && g.cdd.status === 'AWAITING_APPROVAL'));
  });

  it('cash over the legal limit needs a reason, counting the same payer over a week', async () => {
    const acct = await post('/api/v1/client-money/accounts', { name: 'Client Account — GTBank', bankName: 'GTBank', accountNumberLast4: '4821', currency: 'NGN' }, financeAuth);
    assert.equal(acct.status, 201, JSON.stringify(acct.body));
    accountId = acct.body.id;
    const receipt = (body) =>
      post(`/api/v1/matters/${matterId}/client-money/receipts`, {
        bankAccountId: accountId,
        entryDate: lagosToday(),
        counterparty: 'Chief Emeka Okoro',
        purpose: 'Deposit for Plot 7',
        receivedAs: 'CASH',
        ...body,
      });
    const first = await receipt({ amountMinor: 3_000_000 * NAIRA });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await receipt({ amountMinor: 3_000_000 * NAIRA, counterparty: 'chief emeka okoro' });
    assert.equal(second.status, 400, 'together over ₦5m');
    assert.match(second.body.message, /MLPPA/);
    assert.equal((await receipt({ amountMinor: 3_000_000 * NAIRA, cashNote: 'short' })).status, 400);
    const noted = await receipt({ amountMinor: 3_000_000 * NAIRA, cashNote: 'Client insisted; bank was closed. Advised to use transfer next time.' });
    assert.equal(noted.status, 201, JSON.stringify(noted.body));
    assert.equal((await receipt({ amountMinor: 9_000_000 * NAIRA, receivedAs: 'TRANSFER' })).status, 201, 'transfers are not limited');

    const ov = (await get('/api/v1/compliance/overview')).body;
    assert.equal(ov.cashOverLimit.length, 1);
    assert.equal(ov.cashOverLimit[0].note.startsWith('Client insisted'), true);
    const audit = await adminPool.query(`SELECT canonical_payload_json AS p FROM audit_events WHERE entity_id = $1`, [noted.body.id]);
    assert.ok(audit.rows.some((r) => JSON.parse(r.p).overCashLimit === true || JSON.parse(r.p).payload?.overCashLimit === true));
  });

  it('a declined enquiry on a restricted matter stays masked in later searches', async () => {
    const secret = await post('/api/v1/compliance/conflict-checks', {
      description: 'Confidential: Adaeze Nwachukwu-Bright succession dispute',
      matterId: restrictedId,
      names: [{ name: 'Adaeze Nwachukwu-Bright', side: 'OTHER_SIDE' }, { name: 'Emeka Okoro', side: 'RELATED' }],
    });
    assert.equal(secret.status, 201, JSON.stringify(secret.body));
    const d = await post(`/api/v1/compliance/conflict-checks/${secret.body.id}/decision`, { decision: 'DECLINED', note: 'Acting for the other beneficiaries already.' });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const later = await check([{ name: 'Adaeze Nwachukwu Bright', side: 'CLIENT' }]);
    const text = JSON.stringify(later.body);
    assert.ok(!text.includes('succession') && !text.includes('AL-SECRET-9'), text);
    assert.ok(later.body.hiddenHits.some((h) => h.sourceLabel === 'Named in an enquiry we declined'));
    const mp = await get(`/api/v1/compliance/conflict-checks/${later.body.id}`);
    assert.ok(mp.body.hits.some((h) => h.source === 'DECLINED_ENQUIRY' && /succession/.test(h.enquiry)));
  });

  it('due diligence is for client-side parties only', async () => {
    const r = await post(
      `/api/v1/matters/${matterId}/parties/${counterpartyId}/cdd`,
      { clientType: 'COMPANY', idType: 'CAC_CERTIFICATE', idNumberLast4: '9911', verifiedOn: lagosToday(), risk: 'LOW', beneficialOwners: [{ name: 'Bisi Adewale', percent: 100 }] },
      lawyerAuth,
    );
    assert.equal(r.status, 400, JSON.stringify(r.body));
  });

  it('background-worker functions refuse to run inside a signed-in session', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.mode', 'WORKSPACE', true)");
      await assert.rejects(c.query('SELECT * FROM legalos_claim_due_reminders(now(), 10, 60)'), /WORKER_ONLY/);
      await c.query('ROLLBACK');
      for (const sql of [
        'SELECT * FROM legalos_claim_client_update_deliveries(now(), 10, 60)',
        'SELECT legalos_mark_overdue_obligations(now())',
      ]) {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.mode', 'PORTAL', true)");
        await assert.rejects(c.query(sql), /WORKER_ONLY/);
        await c.query('ROLLBACK');
      }
      // Outside any session they still work for the workers.
      await c.query('SELECT * FROM legalos_claim_due_reminders(now(), 0, 60)');
    } finally {
      c.release();
    }
  });

  it('keeps firms apart', async () => {
    assert.equal((await get(`/api/v1/compliance/conflict-checks/${waivedCheckId}`, otherFirmAuth)).status, 404);
    const theirs = await check([{ name: 'Lekki Estates Limited', side: 'CLIENT' }, { name: 'Emeka Okoro', side: 'CLIENT' }], otherFirmAuth);
    assert.equal(theirs.status, 201);
    assert.equal(theirs.body.hitCount, 0, 'our names are not in their search');
    assert.equal((await get(`/api/v1/matters/${matterId}/compliance`, otherFirmAuth)).status, 404);
    assert.equal((await get('/api/v1/compliance/overview', otherFirmAuth)).body.cddGaps.length, 0);
    await assert.rejects(appPool.query('SELECT * FROM legalos_conflict_candidates()'), /CONFLICT_SEARCH_WORKSPACE_ONLY|permission denied/);
  });
});
