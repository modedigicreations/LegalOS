// Client account (trust money) ledger: money in, payouts with four-eyes
// approval, no matter ever overdrawn (even under concurrent approvals),
// reversals instead of edits, fee transfers, bank reconciliation, the
// client's statement, MFA step-up, and isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

const lagosToday = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const NAIRA = 100;

describe('LegalOS client account ledger', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, partnerAuth, paralegalAuth, clientAuth, otherFirmAuth;
  let matterId, otherMatterId, accountId, paralegalId, tenantId, receiptId, payoutId;
  const today = lagosToday();
  const yesterday = addCalendarDays(today, -1);

  const req = (method) => (route, body, headers = auth) => apiFetch(baseUrl, route, { method, headers, body });
  const post = req('POST');
  const patch = req('PATCH');
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const money = (suffix = '') => `/api/v1/matters/${matterId}/client-money${suffix}`;

  async function invite(email, fullName, staffRole) {
    const inv = await post('/api/v1/auth/staff/invite', { email, fullName, password: 'InvitedStaffPass!2026', staffRole });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email, password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    assert.equal(login.status, 201, JSON.stringify(login.body));
    return { id: inv.body.userId, auth: bearer(login.body.accessToken) };
  }

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-money-'));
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
        tenantName: 'Adeyemi & Co',
        enabledModules: ['PROPERTY', 'LITIGATION'],
        requireMfaStepUp: false,
        adminFullName: 'Funmi Adeyemi',
        adminEmail: 'funmi@adeyemi.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);

    const partner = await invite('tunde@adeyemi.ng', 'Tunde Partner', 'PARTNER');
    partnerAuth = partner.auth;
    const paralegal = await invite('ngozi@adeyemi.ng', 'Ngozi Paralegal', 'PARALEGAL');
    paralegalAuth = paralegal.auth;
    paralegalId = paralegal.id;

    const m = await post('/api/v1/matters', { title: 'Purchase of Plot 7, Lekki', referenceCode: 'AC-PROP-01', module: 'PROPERTY' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;
    tenantId = (await adminPool.query('SELECT tenant_id FROM matters WHERE id = $1', [matterId])).rows[0].tenant_id;
    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'chidi@client.ng',
      fullName: 'Chidi Eze',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'chidi@client.ng', password: 'ClientPortalPass!2026' }, {});
    clientAuth = bearer(cl.body.accessToken);

    const other = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Strict Firm LP',
        enabledModules: ['PROPERTY'],
        requireMfaStepUp: true,
        adminFullName: 'Strict Partner',
        adminEmail: 'partner@strictfirm.ng',
        adminPassword: 'StrictFirmPartner!2026',
      },
      {},
    );
    assert.equal(other.status, 201, JSON.stringify(other.body));
    otherFirmAuth = bearer(other.body.accessToken);
    otherMatterId = (await post('/api/v1/matters', { title: 'Theirs', referenceCode: 'SF-1', module: 'PROPERTY' }, otherFirmAuth)).body.matterId;
  });

  after(async () => {
    if (adminPool) await adminPool.end().catch(() => {});
    if (appPool) await appPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('only finance roles set up client bank accounts', async () => {
    const body = { name: 'Client Account — GTBank', bankName: 'GTBank', accountNumberLast4: '4821', currency: 'NGN' };
    assert.equal((await post('/api/v1/client-money/accounts', body, paralegalAuth)).status, 403);
    assert.equal((await post('/api/v1/client-money/accounts', { ...body, accountNumberLast4: '0123456789' })).status, 400);
    const created = await post('/api/v1/client-money/accounts', body);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    accountId = created.body.id;
    assert.equal((await post('/api/v1/client-money/accounts', body)).status, 409);
  });

  it('records money in straight away and tells the client', async () => {
    const future = await post(
      money('/receipts'),
      { bankAccountId: accountId, amountMinor: 1000, entryDate: addCalendarDays(today, 2), counterparty: 'Chidi Eze', purpose: 'Deposit' },
      paralegalAuth,
    );
    assert.equal(future.status, 400);
    const r = await post(
      money('/receipts'),
      {
        bankAccountId: accountId,
        amountMinor: 5_000_000 * NAIRA,
        entryDate: yesterday,
        counterparty: 'Chidi Eze',
        bankReference: 'GTB-TRF-88812',
        purpose: 'Purchase price deposit for Plot 7',
      },
      paralegalAuth,
    );
    assert.equal(r.status, 201, JSON.stringify(r.body));
    receiptId = r.body.id;
    assert.equal(r.body.balanceMinor, 5_000_000 * NAIRA);
    const view = await get(money());
    assert.equal(view.body.positions[0].posted, 5_000_000 * NAIRA);
  });

  it('never lets a payout take more than this client holds, counting payouts already waiting', async () => {
    const base = { entryType: 'PAYMENT', bankAccountId: accountId, entryDate: today, counterparty: 'Lekki Estates Ltd', purpose: 'Purchase price' };
    const tooMuch = await post(money('/payouts'), { ...base, amountMinor: 5_000_001 * NAIRA }, paralegalAuth);
    assert.equal(tooMuch.status, 409);
    assert.match(tooMuch.body.message, /CLIENT_MONEY_OVERDRAWN/);
    const p = await post(money('/payouts'), { ...base, amountMinor: 3_000_000 * NAIRA }, paralegalAuth);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.equal(p.body.status, 'PENDING_APPROVAL');
    payoutId = p.body.id;
    const second = await post(money('/payouts'), { ...base, amountMinor: 2_500_000 * NAIRA }, paralegalAuth);
    assert.equal(second.status, 409, 'only ₦2m is left once the pending ₦3m is counted');
  });

  it('needs a second person to approve a payout', async () => {
    assert.equal((await post(money(`/entries/${payoutId}/approve`), {}, paralegalAuth)).status, 403);
    const mine = await post(
      money('/payouts'),
      { entryType: 'REFUND', bankAccountId: accountId, amountMinor: 100_000 * NAIRA, entryDate: today, counterparty: 'Chidi Eze', purpose: 'Refund of excess deposit' },
    );
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const self = await post(money(`/entries/${mine.body.id}/approve`), {});
    assert.equal(self.status, 409);
    assert.match(self.body.message, /FOUR_EYES/);
    assert.equal((await post(money(`/entries/${mine.body.id}/approve`), {}, partnerAuth)).status, 201);

    const ok = await post(money(`/entries/${payoutId}/approve`), { bankReference: 'GTB-OUT-1001' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.balanceMinor, 1_900_000 * NAIRA);
    assert.equal((await post(money(`/entries/${payoutId}/approve`), {}, partnerAuth)).status, 409, 'already decided');
    assert.equal((await post(money(`/entries/${payoutId}/reject`), { note: 'too late now' }, partnerAuth)).status, 409);
  });

  it('a rejected payout releases the money it was holding', async () => {
    const p = await post(
      money('/payouts'),
      { entryType: 'PAYMENT', bankAccountId: accountId, amountMinor: 1_900_000 * NAIRA, entryDate: today, counterparty: 'Lagos Lands Registry', purpose: 'Consent fee' },
      paralegalAuth,
    );
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.equal((await post(money(`/entries/${p.body.id}/reject`), { note: 'x' }, partnerAuth)).status, 400, 'a reason is needed');
    assert.equal((await post(money(`/entries/${p.body.id}/reject`), { note: 'Wrong amount — check the consent fee schedule' }, partnerAuth)).status, 201);
    const view = await get(money());
    assert.equal(view.body.positions[0].available, 1_900_000 * NAIRA);
  });

  it('two approvals racing for the same money: only one goes through', async () => {
    // Two payouts slipped in directly (bypassing the request-time check) that
    // together need more than the ₦1.9m held.
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const r = await adminPool.query(
        `INSERT INTO client_money_entries (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency,
           entry_date, counterparty, purpose, status, requested_by_user_id)
         VALUES ($1,$2,$3,'PAYMENT','OUT',$4,'NGN',$5,'Racer','Race test','PENDING_APPROVAL',$6) RETURNING id`,
        [tenantId, matterId, accountId, 1_000_000 * NAIRA, today, paralegalId],
      );
      ids.push(r.rows[0].id);
    }
    const results = await Promise.all([
      post(money(`/entries/${ids[0]}/approve`), {}),
      post(money(`/entries/${ids[1]}/approve`), {}, partnerAuth),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409], JSON.stringify(results.map((r) => r.body)));
    const loser = results.find((r) => r.status === 409);
    assert.match(loser.body.message, /CLIENT_MONEY_OVERDRAWN/);
    const view = await get(money());
    assert.equal(view.body.positions[0].posted, 900_000 * NAIRA);
    // Tidy the loser up so later tests start from a clean slate.
    const loserId = ids[results.indexOf(loser)];
    assert.equal((await post(money(`/entries/${loserId}/reject`), { note: 'Duplicate of the approved payment' }, partnerAuth)).status, 201);
  });

  it('the database itself refuses edits, deletes and overdrawing', async () => {
    await assert.rejects(
      adminPool.query('UPDATE client_money_entries SET amount_minor = 1 WHERE id = $1', [receiptId]),
      /CLIENT_MONEY_IMMUTABLE/,
    );
    await assert.rejects(
      appPool.query('DELETE FROM client_money_entries WHERE id = $1', [receiptId]),
      /permission denied/,
    );
    await assert.rejects(
      appPool.query('UPDATE client_money_reconciliations SET explanation = $1', ['x']),
      /permission denied/,
    );
    await assert.rejects(
      adminPool.query(
        `INSERT INTO client_money_entries (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency,
           entry_date, counterparty, purpose, status, requested_by_user_id, decided_by_user_id, decided_at)
         VALUES ($1,$2,$3,'PAYMENT','OUT',$4,'NGN',$5,'Sneaky','Sneaky payout','POSTED',$6,
                 (SELECT id FROM users WHERE email = 'funmi@adeyemi.ng'), now())`,
        [tenantId, matterId, accountId, 900_001 * NAIRA, today, paralegalId],
      ),
      /CLIENT_MONEY_OVERDRAWN/,
    );
    await assert.rejects(
      adminPool.query(
        `INSERT INTO client_money_entries (tenant_id, matter_id, bank_account_id, entry_type, direction, amount_minor, currency,
           entry_date, counterparty, purpose, status, requested_by_user_id, decided_by_user_id, decided_at)
         VALUES ($1,$2,$3,'PAYMENT','OUT',100,'NGN',$4,'Self','Self approved','POSTED',$5,$5, now())`,
        [tenantId, matterId, accountId, today, paralegalId],
      ),
      /check constraint/,
      'four eyes is enforced by the database too',
    );
  });

  it('pays billed fees to the office account and marks them paid for good', async () => {
    const fee = await post(`/api/v1/matters/${matterId}/fees`, {
      entryType: 'FIXED_FEE',
      description: 'Professional fees: perfection of title',
      workDate: yesterday,
      amountMinor: 500_000 * NAIRA,
    });
    assert.equal(fee.status, 201, JSON.stringify(fee.body));
    const feeId = fee.body.feeEntryId ?? fee.body.id;
    const transfer = { entryType: 'TRANSFER_TO_OFFICE', bankAccountId: accountId, amountMinor: 500_000 * NAIRA, entryDate: today, counterparty: 'Adeyemi & Co office account', purpose: 'Fees per fee note FN-001', feeEntryId: feeId };
    const early = await post(money('/payouts'), transfer, paralegalAuth);
    assert.equal(early.status, 409, 'unbilled fees cannot be taken');
    assert.equal((await patch(`/api/v1/matters/${matterId}/fees/${feeId}/status`, { status: 'INVOICED', invoiceReference: 'FN-001' })).status, 200);
    assert.equal((await post(money('/payouts'), { ...transfer, amountMinor: 600_000 * NAIRA }, paralegalAuth)).status, 400, 'more than billed');
    const t = await post(money('/payouts'), transfer, paralegalAuth);
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await post(money('/payouts'), transfer, paralegalAuth)).status, 409, 'one transfer per fee');
    assert.equal((await post(money(`/entries/${t.body.id}/approve`), {}, partnerAuth)).status, 201);
    const paid = await adminPool.query('SELECT status FROM fee_entries WHERE id = $1', [feeId]);
    assert.equal(paid.rows[0].status, 'PAID');

    const rev = await post(money(`/entries/${t.body.id}/reverse`), { reason: 'Client disputed the fee note', entryDate: today }, partnerAuth);
    assert.equal(rev.status, 409);
    assert.match(rev.body.message, /FEE_SETTLED/);
    // The money goes back as a receipt from the office account.
    const back = await post(money('/receipts'), {
      bankAccountId: accountId,
      amountMinor: 500_000 * NAIRA,
      entryDate: today,
      counterparty: 'Adeyemi & Co office account',
      purpose: 'Fees returned pending resolution of the dispute',
      tellClient: false,
    });
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.equal(back.body.balanceMinor, 900_000 * NAIRA);

    // A plain mistake is reversed, once, and a reversal cannot be reversed.
    const wrong = await post(money('/receipts'), { bankAccountId: accountId, amountMinor: 70_000 * NAIRA, entryDate: today, counterparty: 'Chidi Eze', purpose: 'Posted to the wrong matter' }, paralegalAuth);
    const undo = await post(money(`/entries/${wrong.body.id}/reverse`), { reason: 'Belongs to another matter', entryDate: today }, partnerAuth);
    assert.equal(undo.status, 201, JSON.stringify(undo.body));
    assert.equal(undo.body.balanceMinor, 900_000 * NAIRA);
    assert.equal((await post(money(`/entries/${wrong.body.id}/reverse`), { reason: 'Again, twice', entryDate: today }, partnerAuth)).status, 409);
    assert.equal((await post(money(`/entries/${undo.body.id}/reverse`), { reason: 'Undo the undo', entryDate: today }, partnerAuth)).status, 409);
  });

  it('cannot reverse a receipt whose money has already been paid out', async () => {
    const r = await post(money(`/entries/${receiptId}/reverse`), { reason: 'Cheque bounced', entryDate: today }, partnerAuth);
    assert.equal(r.status, 409);
    assert.match(r.body.message, /CLIENT_MONEY_OVERDRAWN/);
    assert.equal((await post(money(`/entries/${receiptId}/reverse`), { reason: 'Cheque bounced', entryDate: today }, paralegalAuth)).status, 403);
  });

  it('reconciles against the bank statement and freezes the result', async () => {
    const preview = await get(`/api/v1/client-money/accounts/${accountId}/reconciliation?periodEnd=${today}`);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.ledgerBalanceMinor, 900_000 * NAIRA);
    assert.equal(preview.body.matters[0].referenceCode, 'AC-PROP-01');
    const off = await post(`/api/v1/client-money/accounts/${accountId}/reconciliations`, { periodEnd: today, statementBalanceMinor: 899_950 * NAIRA });
    assert.equal(off.status, 400, 'a difference needs an explanation');
    const withWhy = await post(`/api/v1/client-money/accounts/${accountId}/reconciliations`, {
      periodEnd: today,
      statementBalanceMinor: 899_950 * NAIRA,
      explanation: 'Bank charge of ₦50 debited on the 30th; to be recovered from office account.',
    });
    assert.equal(withWhy.status, 201, JSON.stringify(withWhy.body));
    assert.equal(withWhy.body.differenceMinor, -50 * NAIRA);
    assert.equal((await post(`/api/v1/client-money/accounts/${accountId}/reconciliations`, { periodEnd: addCalendarDays(today, 3), statementBalanceMinor: 0 })).status, 400);
    assert.equal((await get(`/api/v1/client-money/accounts/${accountId}/reconciliation?periodEnd=${today}`, paralegalAuth)).status, 403);

    const overview = await get('/api/v1/client-money');
    assert.equal(overview.status, 200);
    const acct = overview.body.accounts.find((a) => a.id === accountId);
    assert.equal(acct.balanceMinor, 900_000 * NAIRA);
    assert.equal(acct.lastReconciliation.periodEnd, today);
    assert.equal(acct.reconciliationOverdue, false);
    assert.equal(overview.body.matterBalances[0].balanceMinor, 900_000 * NAIRA);
    assert.equal((await post(`/api/v1/client-money/accounts/${accountId}/close`, {})).status, 409, 'still holds money');
  });

  it('shows the client their statement, never approvals or rejected requests', async () => {
    const view = await get(`/api/v1/portal/matters/${matterId}`, clientAuth);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    const cm = view.body.clientMoney;
    assert.deepEqual(cm.held, [{ currency: 'NGN', balanceMinor: 900_000 * NAIRA }]);
    assert.ok(cm.entries.every((e) => !('decisionNote' in e) && !('requestedByUserId' in e)));
    assert.ok(!cm.entries.some((e) => e.purpose === 'Consent fee'), 'rejected request not shown');
    assert.equal(cm.entries[0].balanceAfterMinor, 900_000 * NAIRA);
    assert.ok(view.body.timeline.some((t) => /received into the client account/.test(t.summary)));
    // Portal users cannot reach the workspace ledger.
    assert.ok([401, 403].includes((await get(money(), clientAuth)).status));
  });

  it('every step is on the audit trail', async () => {
    const res = await adminPool.query(`SELECT action FROM audit_events WHERE tenant_id = $1 AND action LIKE 'CLIENT_%'`, [tenantId]);
    const actions = new Set(res.rows.map((r) => r.action));
    for (const a of [
      'CLIENT_ACCOUNT_OPENED',
      'CLIENT_MONEY_RECEIVED',
      'CLIENT_MONEY_PAYOUT_REQUESTED',
      'CLIENT_MONEY_PAYOUT_APPROVED',
      'CLIENT_MONEY_PAYOUT_REJECTED',
      'CLIENT_MONEY_REVERSED',
      'CLIENT_ACCOUNT_RECONCILED',
    ]) {
      assert.ok(actions.has(a), a);
    }
  });

  it('keeps firms apart and asks for an MFA step-up where the firm requires it', async () => {
    assert.equal((await get(money(), otherFirmAuth)).status, 404);
    const theirs = await get('/api/v1/client-money', otherFirmAuth);
    assert.equal(theirs.status, 200);
    assert.equal(theirs.body.accounts.length, 0);
    assert.equal(
      (await post(`/api/v1/matters/${otherMatterId}/client-money/receipts`, { bankAccountId: accountId, amountMinor: 100, entryDate: today, counterparty: 'Someone', purpose: 'Probe' }, otherFirmAuth)).status,
      404,
      "another firm's account cannot be used",
    );
    const stepUp = await post(`/api/v1/matters/${otherMatterId}/client-money/entries/${receiptId}/approve`, {}, otherFirmAuth);
    assert.equal(stepUp.status, 403);
    assert.match(stepUp.body.message, /STEP_UP_MFA_REQUIRED/);
  });
});
