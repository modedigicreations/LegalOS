// Fee notes: VAT on fees only, withholding tax from corporate clients and
// their credit notes, gapless numbering, no double billing, payments that can
// never exceed what is due, settlement from client money, Paystack (with a
// local stand-in for Paystack's API and signed webhooks), cancellation and
// reissue, immutability in the database, and isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool } from '../../packages/db/dist/index.js';
import { addCalendarDays } from '../../packages/contracts/dist/index.js';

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
    body: options.rawBody ?? (options.body ? JSON.stringify(options.body) : undefined),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

const lagosToday = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const N = 100; // kobo per naira
const PAYSTACK_KEY = 'sk_test_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';

/** Just enough of Paystack's API for LegalOS. */
function startPaystackStub() {
  const txns = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status, json) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (req.headers.authorization !== `Bearer ${PAYSTACK_KEY}`) return send(401, { status: false, message: 'Invalid key' });
      if (req.method === 'GET' && req.url.startsWith('/bank')) return send(200, { status: true, data: [] });
      if (req.method === 'POST' && req.url === '/transaction/initialize') {
        const b = JSON.parse(body);
        txns.set(b.reference, { ...b, status: 'ongoing' });
        return send(200, { status: true, data: { authorization_url: `https://checkout.paystack.com/${b.reference}`, reference: b.reference } });
      }
      const m = req.url.match(/^\/transaction\/verify\/(.+)$/);
      if (req.method === 'GET' && m) {
        const t = txns.get(decodeURIComponent(m[1]));
        if (!t) return send(404, { status: false, message: 'Transaction reference not found' });
        return send(200, {
          status: true,
          data: { status: t.status, reference: t.reference, amount: t.paidAmount ?? t.amount, currency: t.currency, paid_at: new Date().toISOString() },
        });
      }
      send(404, { status: false, message: 'Not found' });
    });
  });
  return { server, txns };
}

describe('LegalOS fee notes', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool, stub;
  let auth, partnerAuth, paralegalAuth, clientAuth, otherFirmAuth;
  let matterId, tenantId, feeId, disbId, noteId, bankPaymentId, accountId;
  const today = lagosToday();
  const year = today.slice(0, 4);

  const req = (method) => (route, body, headers = auth) => apiFetch(baseUrl, route, { method, headers, body });
  const post = req('POST');
  const patch = req('PATCH');
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const notes = (suffix = '') => `/api/v1/matters/${matterId}/fee-notes${suffix}`;

  async function invite(email, fullName, staffRole) {
    const inv = await post('/api/v1/auth/staff/invite', { email, fullName, password: 'InvitedStaffPass!2026', staffRole });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email, password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    return bearer(login.body.accessToken);
  }
  async function fee(entryType, description, amountMinor) {
    const r = await post(`/api/v1/matters/${matterId}/fees`, { entryType, description, workDate: today, amountMinor });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.feeEntryId;
  }

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-fees-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const boot = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await boot.query('CREATE DATABASE legalos');
    await boot.end();

    stub = startPaystackStub();
    await new Promise((r) => stub.server.listen(0, '127.0.0.1', r));
    process.env.PAYSTACK_API_BASE = `http://127.0.0.1:${stub.server.address().port}`;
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
        tenantName: 'Nwosu & Partners',
        enabledModules: ['PROPERTY', 'LITIGATION'],
        requireMfaStepUp: false,
        adminFullName: 'Ifeoma Nwosu',
        adminEmail: 'ifeoma@nwosu.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    partnerAuth = await invite('obi@nwosu.ng', 'Obi Partner', 'PARTNER');
    paralegalAuth = await invite('ada@nwosu.ng', 'Ada Paralegal', 'PARALEGAL');

    const m = await post('/api/v1/matters', { title: 'Acquisition of Plot 22, Maitama', referenceCode: 'NP-PROP-22', module: 'PROPERTY' });
    matterId = m.body.matterId;
    tenantId = (await adminPool.query('SELECT tenant_id FROM matters WHERE id = $1', [matterId])).rows[0].tenant_id;
    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'finance@zenithholdings.ng',
      fullName: 'Zenith Holdings Ltd',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'finance@zenithholdings.ng', password: 'ClientPortalPass!2026' }, {});
    clientAuth = bearer(cl.body.accessToken);

    const other = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Elsewhere Chambers',
        enabledModules: ['PROPERTY'],
        requireMfaStepUp: false,
        adminFullName: 'Else Where',
        adminEmail: 'partner@elsewhere.ng',
        adminPassword: 'ElsewherePartner!2026',
      },
      {},
    );
    otherFirmAuth = bearer(other.body.accessToken);
  });

  after(async () => {
    if (adminPool) await adminPool.end().catch(() => {});
    if (appPool) await appPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (stub) stub.server.close();
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('firm settings: VAT, WHT rate and numbering', async () => {
    const bad = await post('/api/v1/fee-notes/settings', { prefix: 'fn lower', vatRegistered: true, whtRateBp: 1000 });
    assert.equal(bad.status, 400);
    assert.equal((await post('/api/v1/fee-notes/settings', { prefix: 'NP/', vatRegistered: true, whtRateBp: 1000 }, paralegalAuth)).status, 403);
    const ok = await post('/api/v1/fee-notes/settings', {
      prefix: 'NP/',
      vatRegistered: true,
      vatRateBp: 750,
      tin: '12345678-0001',
      whtRateBp: 1000,
      defaultDueDays: 14,
      paymentInstructions: 'Pay to Nwosu & Partners, Access Bank 0123456789',
      scales: [{ id: 'sale-purchase', name: 'Sale or purchase of land', rateBp: 500, minimumMinor: 50_000 * N }],
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const s = await get('/api/v1/fee-notes/settings');
    assert.equal(s.body.vatRateBp, 750);
    assert.equal(s.body.paystack.configured, false);
  });

  it('VAT is charged on fees only; a company deducts WHT on fees only', async () => {
    feeId = await fee('FIXED_FEE', 'Professional fees: perfection of title', 1_000_000 * N);
    disbId = await fee('DISBURSEMENT', 'Search fees at AGIS', 50_000 * N);
    const company = await post(notes('/preview'), { feeEntryIds: [feeId, disbId], billToType: 'COMPANY' });
    assert.equal(company.status, 200, JSON.stringify(company.body));
    assert.deepEqual(company.body, {
      feesMinor: 1_000_000 * N,
      disbursementsMinor: 50_000 * N,
      vatMinor: 75_000 * N,
      totalMinor: 1_125_000 * N,
      whtMinor: 100_000 * N,
      cashDueMinor: 1_025_000 * N,
    });
    const person = await post(notes('/preview'), { feeEntryIds: [feeId, disbId], billToType: 'INDIVIDUAL' });
    assert.equal(person.body.whtMinor, 0);
  });

  it('issues a numbered fee note and never bills the same entry twice', async () => {
    const body = { feeEntryIds: [feeId, disbId], billToName: 'Zenith Holdings Ltd', billToType: 'COMPANY', issueDate: today, dueDays: 14 };
    assert.equal((await post(notes(), body, paralegalAuth)).status, 403);
    assert.equal((await post(notes(), { ...body, issueDate: addCalendarDays(today, 1) })).status, 400);
    const r = await post(notes(), body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    noteId = r.body.id;
    assert.equal(r.body.number, `NP/${year}/0001`);
    assert.equal((await post(notes(), body)).status, 409, 'already billed');
    const entry = await adminPool.query('SELECT status, invoice_reference FROM fee_entries WHERE id = $1', [feeId]);
    assert.deepEqual(entry.rows[0], { status: 'INVOICED', invoice_reference: `NP/${year}/0001` });
    const direct = await patch(`/api/v1/matters/${matterId}/fees/${feeId}/status`, { status: 'WRITTEN_OFF', note: 'Trying to bypass' });
    assert.equal(direct.status, 409);
    assert.match(direct.body.message, /FEE_ON_NOTE/);
  });

  it('payments can never exceed what is due; WHT is settled by credit note', async () => {
    const pay = (b, h) => post(notes(`/${noteId}/payments`), { receivedOn: today, reference: 'ACC-TRF-1', ...b }, h);
    const over = await pay({ method: 'BANK_TRANSFER', amountMinor: 1_025_001 * N });
    assert.equal(over.status, 409, 'more than the cash due after WHT');
    assert.match(over.body.message, /OVERPAYMENT/);
    const part = await pay({ method: 'BANK_TRANSFER', amountMinor: 500_000 * N });
    assert.equal(part.status, 201, JSON.stringify(part.body));
    assert.equal(part.body.status, 'PART_PAID');
    bankPaymentId = part.body.paymentId;
    assert.equal((await pay({ method: 'WHT_CREDIT_NOTE', amountMinor: 100_001 * N, reference: 'FIRS-WHT-77' })).status, 409);
    const wht = await pay({ method: 'WHT_CREDIT_NOTE', amountMinor: 100_000 * N, reference: 'FIRS-WHT-77' });
    assert.equal(wht.status, 201);
    assert.equal(wht.body.outstandingMinor, 525_000 * N);
    assert.equal((await pay({ method: 'CASH', amountMinor: 1 }, paralegalAuth)).status, 403);
  });

  it('a mistaken payment is reversed once, never edited', async () => {
    const r = await post(notes(`/${noteId}/payments/${bankPaymentId}/reverse`), { reason: 'Credit was for another client' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.outstandingMinor, 1_025_000 * N);
    assert.equal((await post(notes(`/${noteId}/payments/${bankPaymentId}/reverse`), { reason: 'Again please' })).status, 409);
    await assert.rejects(appPool.query('UPDATE fee_note_payments SET amount_minor = 1'), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM fee_notes'), /permission denied/);
    await assert.rejects(
      adminPool.query('UPDATE fee_notes SET total_minor = total_minor + 1, fees_minor = fees_minor + 1 WHERE id = $1', [noteId]),
      /FEE_NOTE_IMMUTABLE/,
    );
  });

  it('settles from client money through the two-person approval, then the note is closed', async () => {
    const acct = await post('/api/v1/client-money/accounts', { name: 'Client Account', bankName: 'Access Bank', accountNumberLast4: '7788', currency: 'NGN' });
    accountId = acct.body.id;
    await post(`/api/v1/matters/${matterId}/client-money/receipts`, {
      bankAccountId: accountId,
      amountMinor: 2_000_000 * N,
      entryDate: today,
      counterparty: 'Zenith Holdings Ltd',
      purpose: 'Funds for the acquisition',
    });
    const cm = await get(`/api/v1/matters/${matterId}/client-money`);
    assert.equal(cm.body.openFeeNotes[0].dueMinor, 1_025_000 * N);
    const base = { entryType: 'TRANSFER_TO_OFFICE', bankAccountId: accountId, entryDate: today, counterparty: 'Office account', purpose: 'Fee note', feeNoteId: noteId };
    assert.equal((await post(`/api/v1/matters/${matterId}/client-money/payouts`, { ...base, amountMinor: 1_025_001 * N }, paralegalAuth)).status, 400);
    const t = await post(`/api/v1/matters/${matterId}/client-money/payouts`, { ...base, amountMinor: 1_025_000 * N }, paralegalAuth);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await post(notes(`/${noteId}/cancel`), { reason: 'Changed our mind' })).status, 409, 'transfer pending');
    const ok = await post(`/api/v1/matters/${matterId}/client-money/entries/${t.body.id}/approve`, {}, partnerAuth);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const d = await get(notes(`/${noteId}`));
    assert.equal(d.body.note.status, 'PAID');
    assert.ok(d.body.payments.some((p) => p.method === 'CLIENT_ACCOUNT'));
    const entries = await adminPool.query('SELECT status FROM fee_entries WHERE id = ANY($1::uuid[])', [[feeId, disbId]]);
    assert.deepEqual(entries.rows.map((r) => r.status), ['PAID', 'PAID']);
    const rev = await post(`/api/v1/matters/${matterId}/client-money/entries/${t.body.id}/reverse`, { reason: 'Mistake', entryDate: today }, partnerAuth);
    assert.equal(rev.status, 409);
    assert.equal((await post(notes(`/${noteId}/payments/${d.body.payments[0].id}/reverse`), { reason: 'After the fact' })).status, 409);
    assert.equal((await post(notes(`/${noteId}/cancel`), { reason: 'After the fact' })).status, 409);
  });

  it('cancelling frees the entries for a new fee note; numbers keep counting', async () => {
    const f = await fee('FIXED_FEE', 'Drafting deed of assignment', 300_000 * N);
    const n = await post(notes(), { feeEntryIds: [f], billToName: 'Zenith Holdings Ltd', billToType: 'COMPANY', issueDate: today, dueDays: 7 });
    assert.equal(n.body.number, `NP/${year}/0002`);
    assert.equal((await post(notes(`/${n.body.id}/cancel`), { reason: 'no' })).status, 400, 'a reason is needed');
    assert.equal((await post(notes(`/${n.body.id}/cancel`), { reason: 'Wrong client name on the bill' })).status, 201);
    assert.equal((await adminPool.query('SELECT status FROM fee_entries WHERE id = $1', [f])).rows[0].status, 'UNBILLED');
    const again = await post(notes(), { feeEntryIds: [f], billToName: 'Zenith Holdings Limited', billToType: 'COMPANY', issueDate: today, dueDays: 7 });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.number, `NP/${year}/0003`);
  });

  it('the client sees their fee notes, never cancelled ones or internal references', async () => {
    const list = await get(`/api/v1/portal/matters/${matterId}/fee-notes`, clientAuth);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.notes.map((n) => n.number).sort(), [`NP/${year}/0001`, `NP/${year}/0003`]);
    assert.equal(list.body.onlinePayment, false);
    const doc = await get(`/api/v1/portal/matters/${matterId}/fee-notes/${noteId}`, clientAuth);
    assert.equal(doc.status, 200);
    assert.equal(doc.body.lines.length, 2);
    assert.ok(doc.body.payments.every((p) => p.reason === undefined));
    const open = list.body.notes.find((n) => n.number.endsWith('0003'));
    const pay = await post(`/api/v1/portal/matters/${matterId}/fee-notes/${open.id}/pay`, {}, clientAuth);
    assert.equal(pay.status, 409, 'online payment not set up');
  });

  it('pays online with Paystack: signed webhook, verified with Paystack, recorded once', async () => {
    assert.equal((await post('/api/v1/fee-notes/settings/paystack', { secretKey: 'pk_live_nope' })).status, 400);
    const set = await post('/api/v1/fee-notes/settings/paystack', { secretKey: PAYSTACK_KEY });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    const s = await get('/api/v1/fee-notes/settings');
    assert.equal(JSON.stringify(s.body).includes(PAYSTACK_KEY), false, 'the key is never sent back');
    assert.match(s.body.paystack.keyHint, /Test key ending/);
    const stored = await adminPool.query('SELECT paystack_secret_enc FROM fee_note_settings WHERE tenant_id = $1', [tenantId]);
    assert.equal(stored.rows[0].paystack_secret_enc.includes('sk_test'), false, 'stored encrypted');

    const list = await get(`/api/v1/portal/matters/${matterId}/fee-notes`, clientAuth);
    const open = list.body.notes.find((n) => n.number.endsWith('0003'));
    // 300,000 fees + 22,500 VAT, less 30,000 WHT the company deducts.
    assert.equal(open.cashOutstandingMinor, 292_500 * N);
    const pay = await post(`/api/v1/portal/matters/${matterId}/fee-notes/${open.id}/pay`, {}, clientAuth);
    assert.equal(pay.status, 201, JSON.stringify(pay.body));
    assert.match(pay.body.authorizationUrl, /^https:\/\/checkout\.paystack\.com\//);
    const reference = pay.body.reference;
    assert.equal(stub.txns.get(reference).amount, 292_500 * N);
    assert.equal(stub.txns.get(reference).email, 'finance@zenithholdings.ng');

    // Not paid yet: nothing recorded.
    const early = await post(`/api/v1/portal/matters/${matterId}/paystack/verify`, { reference }, clientAuth);
    assert.equal(early.body.status, 'PENDING');

    stub.txns.get(reference).status = 'success';
    const event = JSON.stringify({ event: 'charge.success', data: { reference } });
    const forged = await apiFetch(baseUrl, '/api/v1/webhooks/paystack', {
      method: 'POST',
      headers: { 'x-paystack-signature': createHmac('sha512', 'sk_test_wrong').update(event).digest('hex') },
      rawBody: event,
    });
    assert.equal(forged.status, 401);
    const signed = { 'x-paystack-signature': createHmac('sha512', PAYSTACK_KEY).update(event).digest('hex') };
    const hook = await apiFetch(baseUrl, '/api/v1/webhooks/paystack', { method: 'POST', headers: signed, rawBody: event });
    assert.equal(hook.status, 200, JSON.stringify(hook.body));
    assert.equal(hook.body.appliedMinor, 292_500 * N);
    assert.equal(hook.body.feeNoteStatus, 'AWAITING_WHT_CREDIT');
    const twice = await apiFetch(baseUrl, '/api/v1/webhooks/paystack', { method: 'POST', headers: signed, rawBody: event });
    assert.equal(twice.body.alreadyRecorded, true);
    const back = await post(`/api/v1/portal/matters/${matterId}/paystack/verify`, { reference }, clientAuth);
    assert.equal(back.body.alreadyRecorded, true);
    const payments = await adminPool.query('SELECT count(*)::int AS n FROM fee_note_payments WHERE paystack_reference = $1', [reference]);
    assert.equal(payments.rows[0].n, 1);

    // Someone else's reference cannot be checked through this client's portal.
    assert.equal((await post(`/api/v1/portal/matters/${matterId}/paystack/verify`, { reference: 'LOS-00000000-nope' }, clientAuth)).status, 404);
  });

  it('aged debtors and firm list', async () => {
    const list = await get('/api/v1/fee-notes');
    assert.equal(list.status, 200);
    assert.equal(list.body.notes.length, 3);
    const ngn = list.body.aged.find((a) => a.currency === 'NGN');
    assert.equal(ngn.current, 0, 'only the WHT is left on the open note');
    assert.equal(ngn.whtAwaited, 30_000 * N);
  });

  it('bank transfer: firm accounts are guarded, copied onto each note, and client notices are confirmed by the firm', async () => {
    const acct = { id: 'gtb-office', bankName: 'GTBank', accountName: 'Nwosu & Partners', accountNumber: '0123456789', currency: 'NGN' };
    assert.equal((await post('/api/v1/fee-notes/settings/bank-accounts', { accounts: [acct] }, paralegalAuth)).status, 403);
    assert.equal((await post('/api/v1/fee-notes/settings/bank-accounts', { accounts: [acct] }, partnerAuth)).status, 403, 'only the managing partner');
    const bad = await post('/api/v1/fee-notes/settings/bank-accounts', { accounts: [{ ...acct, accountNumber: '012345678' }] });
    assert.equal(bad.status, 400, 'a NUBAN has 10 digits');
    const set = await post('/api/v1/fee-notes/settings/bank-accounts', { accounts: [acct] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal((await get('/api/v1/fee-notes/settings')).body.bankAccounts[0].accountNumber, '0123456789');
    const audit = await adminPool.query(
      `SELECT canonical_payload_json AS p FROM audit_events WHERE action = 'FEE_NOTE_BANK_ACCOUNTS_CHANGED' ORDER BY seq_no DESC LIMIT 1`,
    );
    assert.ok(audit.rows[0].p.includes('••6789') && !audit.rows[0].p.includes('0123456789'), 'audit shows only the last four digits');

    const f = await fee('FIXED_FEE', 'Perfection of title', 200_000 * N);
    const n = await post(notes(), { feeEntryIds: [f], billToName: 'Zenith Holdings Ltd', billToType: 'COMPANY', issueDate: today, dueDays: 14 });
    assert.equal(n.status, 201, JSON.stringify(n.body));
    const id = n.body.id;
    // A later change of account never alters a note already sent.
    await post('/api/v1/fee-notes/settings/bank-accounts', { accounts: [{ ...acct, accountNumber: '9876543210' }] });
    const doc = await get(notes(`/${id}`));
    assert.equal(doc.body.note.payTo[0].accountNumber, '0123456789');
    await assert.rejects(adminPool.query(`UPDATE fee_notes SET pay_to = '[]'::jsonb WHERE id = $1`, [id]), /FEE_NOTE_IMMUTABLE/);

    const portal = (suffix) => `/api/v1/portal/matters/${matterId}/fee-notes${suffix}`;
    const list = await get(portal(''), clientAuth);
    assert.equal(list.body.notes.find((x) => x.id === id).payTo[0].accountNumber, '0123456789');
    const notice = (body) => post(portal(`/${id}/payment-notices`), body, clientAuth);
    assert.equal((await notice({ amountMinor: 195_001 * N, paidOn: today, payerName: 'Zenith Holdings Ltd' })).status, 400, 'more than the cash due');
    assert.equal((await notice({ amountMinor: 1_000 * N, paidOn: addCalendarDays(today, 2), payerName: 'Zenith' })).status, 400, 'future date');
    assert.equal((await notice({ amountMinor: 1_000 * N, paidOn: today, payerName: 'Zenith', intakeDropId: noteId })).status, 400, 'not their upload');
    // Proof uploads follow the firm's existing per-party switch.
    await adminPool.query(`UPDATE matter_parties SET can_submit_quarantined_intake = true WHERE matter_id = $1 AND party_role = 'CLIENT'`, [matterId]);
    const drop = await post(
      `/api/v1/portal/matters/${matterId}/intake-drops`,
      {
        title: 'Transfer receipt',
        fileName: 'receipt.pdf',
        mimeType: 'application/pdf',
        purpose: 'PAYMENT_RECEIPT',
        contentBase64: Buffer.from('%PDF-1.4 GTBank transfer NGN 100,000').toString('base64'),
      },
      clientAuth,
    );
    assert.equal(drop.status, 201, JSON.stringify(drop.body));
    const sent = await notice({ amountMinor: 100_000 * N, paidOn: today, payerName: 'Zenith Holdings Ltd', bankReference: 'NIP-0001', intakeDropId: drop.body.intakeId });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal((await get(notes(`/${id}`))).body.note.paidCashMinor, 0, 'nothing is recorded until the firm confirms');
    assert.equal((await post(portal(`/${id}/payment-notices`), { amountMinor: 100, paidOn: today, payerName: 'X Y' }, otherFirmAuth)).status >= 401, true);

    const firm = await get('/api/v1/fee-notes');
    assert.ok(firm.body.paymentsToConfirm.some((x) => x.id === sent.body.id && x.hasProof));
    const confirm = (nid, body, h = auth) => post(notes(`/${id}/payment-notices/${nid}/confirm`), body, h);
    assert.equal((await confirm(sent.body.id, { amountMinor: 100_000 * N, receivedOn: today, reference: 'NIP-0001' }, paralegalAuth)).status, 403);
    const ok = await confirm(sent.body.id, { amountMinor: 100_000 * N, receivedOn: today, reference: 'GTB statement NIP-0001' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'PART_PAID');
    assert.equal((await confirm(sent.body.id, { amountMinor: 100_000 * N, receivedOn: today, reference: 'again' })).status, 409, 'once only');

    const second = await notice({ amountMinor: 50_000 * N, paidOn: today, payerName: 'Zenith Holdings Ltd' });
    const reject = (body) => post(notes(`/${id}/payment-notices/${second.body.id}/reject`), body);
    assert.equal((await reject({ reason: 'no' })).status, 400);
    assert.equal((await reject({ reason: 'No such transfer on our statement' })).status, 200);
    const mine = (await get(portal(''), clientAuth)).body.notices.filter((x) => x.feeNoteId === id);
    assert.deepEqual(mine.map((x) => x.status).sort(), ['CONFIRMED', 'REJECTED']);
    assert.equal(mine.find((x) => x.status === 'REJECTED').decisionNote, 'No such transfer on our statement');
    await assert.rejects(
      adminPool.query(`UPDATE fee_note_payment_notices SET amount_minor = 1 WHERE id = $1`, [second.body.id]),
      /PAYMENT_NOTICE_FINAL/,
    );
    await assert.rejects(
      appPool.query(`DELETE FROM fee_note_payment_notices WHERE id = $1`, [second.body.id]),
      /permission denied/,
    );

    for (let i = 0; i < 3; i++) assert.equal((await notice({ amountMinor: 1_000 * N, paidOn: today, payerName: 'Zenith' })).status, 201);
    assert.equal((await notice({ amountMinor: 1_000 * N, paidOn: today, payerName: 'Zenith' })).status, 409, 'no flood of unchecked notices');

    // Cash already promised by a client-account transfer cannot be recorded twice.
    const t = await post(
      `/api/v1/matters/${matterId}/client-money/payouts`,
      { entryType: 'TRANSFER_TO_OFFICE', bankAccountId: accountId, entryDate: today, counterparty: 'Office account', purpose: 'Fee note balance', feeNoteId: id, amountMinor: 95_000 * N },
      paralegalAuth,
    );
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const pay = (amountMinor) => post(notes(`/${id}/payments`), { method: 'BANK_TRANSFER', amountMinor, receivedOn: today, reference: 'Direct transfer' });
    const clash = await pay(10_000 * N);
    assert.equal(clash.status, 409, JSON.stringify(clash.body));
    assert.match(clash.body.message, /TRANSFER_PENDING/);
    const pending = (await get(portal(''), clientAuth)).body.notices.find((x) => x.status === 'PENDING');
    assert.equal((await confirm(pending.id, { amountMinor: 1_000 * N, receivedOn: today, reference: 'GTB statement line 42' })).status, 409, 'confirming a notice too');
    assert.equal((await post(`/api/v1/matters/${matterId}/client-money/entries/${t.body.id}/reject`, { note: 'Client paid directly instead' }, partnerAuth)).status, 201);
    assert.equal((await pay(10_000 * N)).status, 201, 'fine once the transfer is rejected');
  });

  it('keeps firms apart', async () => {
    assert.equal((await get(notes(`/${noteId}`), otherFirmAuth)).status, 404);
    const theirs = await get('/api/v1/fee-notes', otherFirmAuth);
    assert.equal(theirs.body.notes.length, 0);
    assert.equal((await get(`/api/v1/portal/matters/${matterId}/fee-notes`, otherFirmAuth)).status >= 401, true);
    const audit = await adminPool.query(`SELECT DISTINCT action FROM audit_events WHERE tenant_id = $1 AND action LIKE 'FEE_NOTE%'`, [tenantId]);
    const actions = audit.rows.map((r) => r.action);
    for (const a of ['FEE_NOTE_ISSUED', 'FEE_NOTE_PAYMENT_RECORDED', 'FEE_NOTE_PAYMENT_REVERSED', 'FEE_NOTE_CANCELLED', 'FEE_NOTE_PAID_ONLINE']) {
      assert.ok(actions.includes(a), a);
    }
  });
});
