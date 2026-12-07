// Court diary and litigation deadlines: cases and the chain of court dates,
// "what happened in court" in one step, rule deadlines from court rules with
// firm confirmation and the firm calendar, the cause list, what clients see,
// and isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool } from '../../packages/db/dist/index.js';
import { addCalendarDays, computeCourtDeadline } from '../../packages/contracts/dist/index.js';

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

describe('LegalOS court diary', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool;
  let auth, paralegalAuth, clientAuth, otherFirmAuth;
  let matterId, otherMatterId, caseId, firstHearingId, nextHearingId, paralegalId;
  const today = lagosToday();
  const yesterday = addCalendarDays(today, -1);

  const req = (method) => (route, body, headers = auth) => apiFetch(baseUrl, route, { method, headers, body });
  const post = req('POST');
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-court-'));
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

    const reg = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Bello Chambers',
        enabledModules: ['LITIGATION', 'PROPERTY'],
        requireMfaStepUp: false,
        adminFullName: 'Amina Bello',
        adminEmail: 'amina@bellochambers.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);

    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'kunle@bellochambers.ng',
      fullName: 'Kunle Paralegal',
      password: 'InvitedStaffPass!2026',
      staffRole: 'PARALEGAL',
    });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    paralegalId = inv.body.userId;
    const pl = await post(
      '/api/v1/auth/login-workspace',
      { email: 'kunle@bellochambers.ng', password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    paralegalAuth = bearer(pl.body.accessToken);

    const m = await post('/api/v1/matters', { title: 'Okoro v. Lekki Estates', referenceCode: 'BC-LIT-01', module: 'LITIGATION' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;
    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'okoro@client.ng',
      fullName: 'Emeka Okoro',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'okoro@client.ng', password: 'ClientPortalPass!2026' }, {});
    clientAuth = bearer(cl.body.accessToken);

    const other = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Other Firm LP',
        enabledModules: ['LITIGATION'],
        requireMfaStepUp: false,
        adminFullName: 'Other Partner',
        adminEmail: 'partner@otherfirm.ng',
        adminPassword: 'OtherFirmPartner!2026',
      },
      {},
    );
    otherFirmAuth = bearer(other.body.accessToken);
    otherMatterId = (await post('/api/v1/matters', { title: 'Theirs', referenceCode: 'OF-1', module: 'LITIGATION' }, otherFirmAuth)).body.matterId;
  });

  after(async () => {
    if (adminPool) await adminPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('opens a case with its first court date and a reminder for counsel', async () => {
    const res = await post(`/api/v1/matters/${matterId}/court/cases`, {
      court: 'LAGOS_HC',
      courtName: 'High Court of Lagos State, Ikeja Division',
      suitNumber: 'ID/1234/2026',
      judge: 'Hon. Justice A. Ade',
      courtroom: 'Court 12',
      ourSide: 'CLAIMANT',
      otherSide: 'Lekki Estates Ltd',
      firstHearing: { date: yesterday, time: '09:00', purpose: 'MENTION', appearingUserId: paralegalId },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    caseId = res.body.caseId;
    firstHearingId = res.body.hearingId;
    const ob = await adminPool.query(
      'SELECT o.obligation_type, o.responsible_user_id, o.court_case_id FROM court_hearings h JOIN obligations o ON o.id = h.obligation_id WHERE h.id = $1',
      [firstHearingId],
    );
    assert.equal(ob.rows[0].obligation_type, 'HEARING_DATE');
    assert.equal(ob.rows[0].responsible_user_id, paralegalId);
    assert.equal(ob.rows[0].court_case_id, caseId);

    const dup = await post(`/api/v1/matters/${matterId}/court/cases`, {
      court: 'LAGOS_HC',
      courtName: 'High Court of Lagos State',
      suitNumber: 'id/1234/2026',
      ourSide: 'CLAIMANT',
    });
    assert.equal(dup.status, 409);
  });

  it('allows one open date per case', async () => {
    const again = await post(`/api/v1/matters/${matterId}/court/cases/${caseId}/hearings`, {
      date: addCalendarDays(today, 10),
      purpose: 'HEARING',
    });
    assert.equal(again.status, 409);
    assert.match(again.body.message, /already has a date/);
  });

  it('shows dates that passed without an outcome on the cause list', async () => {
    const list = await get('/api/v1/court/cause-list');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(list.body.outcomeMissing.some((h) => h.id === firstHearingId));
    const mine = await get('/api/v1/court/cause-list?mine=true');
    assert.equal(mine.body.outcomeMissing.length, 0, 'the partner is not appearing');
    const theirs = await get('/api/v1/court/cause-list?mine=true', paralegalAuth);
    assert.ok(theirs.body.outcomeMissing.some((h) => h.id === firstHearingId));
  });

  it('only the firm can confirm a rule; confirmation changes the day count and is audited', async () => {
    const rules = await get('/api/v1/court/rules');
    const defence = rules.body.rules.find((r) => r.id === 'LAGOS_DEFENCE');
    assert.equal(defence.confirmed, null);
    assert.equal(defence.basis, 'CHECK');
    assert.equal(rules.body.rules.find((r) => r.id === 'APPEAL_COA_FINAL').basis, 'STATUTE');

    assert.equal((await post('/api/v1/court/rules/LAGOS_DEFENCE', { amount: 30 }, paralegalAuth)).status, 403);
    assert.equal((await post('/api/v1/court/rules/NOT_A_RULE', { amount: 30 })).status, 404);
    const ok = await post('/api/v1/court/rules/LAGOS_DEFENCE', { amount: 42, note: 'Checked against Order 15' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const after = (await get('/api/v1/court/rules')).body.rules.find((r) => r.id === 'LAGOS_DEFENCE');
    assert.equal(after.amount, 42);
    assert.equal(after.confirmed.by, 'Amina Bello');
    const audit = await adminPool.query("SELECT id FROM audit_events WHERE action = 'COURT_RULE_CONFIRMED'");
    assert.equal(audit.rows.length, 1);
  });

  it('computes deadlines with public and firm-declared holidays', async () => {
    const start = '2026-12-18';
    const base = await post('/api/v1/court/compute', { startDate: start, amount: 7, unit: 'DAYS' });
    assert.equal(base.body.dueDate, '2026-12-28', JSON.stringify(base.body));
    const add = await post('/api/v1/court/calendar', { kind: 'HOLIDAY', name: 'Declared public holiday', from: '2026-12-28' });
    assert.equal(add.status, 201, JSON.stringify(add.body));
    const moved = await post('/api/v1/court/compute', { startDate: start, amount: 7, unit: 'DAYS' });
    assert.equal(moved.body.dueDate, '2026-12-29');
    assert.ok(moved.body.explanation.some((l) => l.includes('Declared public holiday')));
    assert.equal((await post('/api/v1/court/calendar', { kind: 'HOLIDAY', name: 'Nope', from: '2026-12-30' }, paralegalAuth)).status, 403);
    // A firm's calendar is its own.
    const theirs = await apiFetch(baseUrl, '/api/v1/court/compute', {
      method: 'POST',
      headers: otherFirmAuth,
      body: { startDate: start, amount: 7, unit: 'DAYS' },
    });
    assert.equal(theirs.body.dueDate, '2026-12-28');
  });

  it('an adjournment needs the next date', async () => {
    const vac = await post(`/api/v1/matters/${matterId}/court/hearings/${firstHearingId}/outcome`, { outcome: 'ADJOURNED' });
    assert.equal(vac.status, 400, 'adjournment needs the next date');
  });

  it('records what happened: closes the date, sets the next one and creates rule deadlines', async () => {
    const nextDate = addCalendarDays(today, 30);
    const res = await post(
      `/api/v1/matters/${matterId}/court/hearings/${firstHearingId}/outcome`,
      {
        outcome: 'ADJOURNED',
        adjournmentReason: 'Defendant served late; asked for time',
        counselNote: 'Opposing counsel conceded costs of N50,000.',
        nextHearing: { date: nextDate, time: '10:00', purpose: 'HEARING' },
        deadlines: [{ ruleId: 'LAGOS_REPLY', startDate: today }],
      },
      paralegalAuth,
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    nextHearingId = res.body.nextHearingId;
    assert.ok(nextHearingId);

    const expected = computeCourtDeadline(today, 14, 'DAYS', { extra: [{ date: '2026-12-28', name: 'Declared public holiday', kind: 'HOLIDAY' }] }).dueDate;
    assert.equal(res.body.deadlines[0].dueDate, expected);

    const first = (await adminPool.query('SELECT status, outcome, next_hearing_id, obligation_id FROM court_hearings WHERE id = $1', [firstHearingId])).rows[0];
    assert.equal(first.status, 'DONE');
    assert.equal(first.outcome, 'ADJOURNED');
    assert.equal(first.next_hearing_id, nextHearingId);
    assert.equal((await adminPool.query('SELECT status FROM obligations WHERE id = $1', [first.obligation_id])).rows[0].status, 'FULFILLED');

    const next = (await adminPool.query('SELECT appearing_user_id, previous_hearing_id FROM court_hearings WHERE id = $1', [nextHearingId])).rows[0];
    assert.equal(next.appearing_user_id, paralegalId, 'same counsel carries on');
    assert.equal(next.previous_hearing_id, firstHearingId);

    const filing = (
      await adminPool.query(
        `SELECT o.obligation_type, o.court_rule_id, o.description, o.status,
                (SELECT count(*)::int FROM reminder_outbox r WHERE r.obligation_id = o.id AND r.status = 'PENDING') AS reminders
           FROM obligations o WHERE o.id = $1`,
        [res.body.deadlines[0].obligationId],
      )
    ).rows[0];
    assert.equal(filing.obligation_type, 'FILING');
    assert.equal(filing.court_rule_id, 'LAGOS_REPLY');
    assert.match(filing.description, /not yet confirmed by the firm/);
    assert.ok(filing.reminders >= 1);

    // Appears in the firm-wide deadline register.
    const reg = await get('/api/v1/obligations');
    assert.ok(reg.body.obligations.some((o) => o.id === res.body.deadlines[0].obligationId));

    const again = await post(`/api/v1/matters/${matterId}/court/hearings/${firstHearingId}/outcome`, { outcome: 'HELD' });
    assert.equal(again.status, 409);
    const future = await post(`/api/v1/matters/${matterId}/court/hearings/${nextHearingId}/outcome`, { outcome: 'HELD' });
    assert.equal(future.status, 400);
  });

  it('rejects a rule from another court', async () => {
    // Move the open date to yesterday so an outcome can be recorded.
    await adminPool.query('UPDATE court_hearings SET hearing_date = $1::date WHERE id = $2', [yesterday, nextHearingId]);
    const res = await post(`/api/v1/matters/${matterId}/court/hearings/${nextHearingId}/outcome`, {
      outcome: 'HELD',
      deadlines: [{ ruleId: 'COA_APPELLANT_BRIEF', startDate: today }],
    });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /does not apply/);
    const still = (await adminPool.query('SELECT status FROM court_hearings WHERE id = $1', [nextHearingId])).rows[0];
    assert.equal(still.status, 'SCHEDULED', 'nothing saved when one part fails');
  });

  it('shows the client the dates and plain summary, never the internal note or reason', async () => {
    const view = await get(`/api/v1/portal/matters/${matterId}`, clientAuth);
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.ok(view.body.courtDates.length >= 2);
    const raw = JSON.stringify(view.body);
    assert.ok(!raw.includes('N50,000') && !raw.includes('served late'), 'internal note and reason stay internal');
    assert.ok(view.body.timeline.some((t) => /adjourned to/.test(t.summary)));
  });

  it('a judgment concludes the case and sets the appeal deadline from statute', async () => {
    const res = await post(`/api/v1/matters/${matterId}/court/hearings/${nextHearingId}/outcome`, {
      outcome: 'JUDGMENT_DELIVERED',
      clientSummary: 'Judgment was given in your favour.',
      deadlines: [{ ruleId: 'APPEAL_COA_FINAL', startDate: yesterday }],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.caseConcluded, true);
    const c = (await adminPool.query('SELECT status, concluded_outcome FROM court_cases WHERE id = $1', [caseId])).rows[0];
    assert.equal(c.status, 'CONCLUDED');
    const desc = (await adminPool.query('SELECT description FROM obligations WHERE id = $1', [res.body.deadlines[0].obligationId])).rows[0].description;
    assert.match(desc, /Period set by statute/);
    const sched = await post(`/api/v1/matters/${matterId}/court/cases/${caseId}/hearings`, { date: addCalendarDays(today, 5), purpose: 'MENTION' });
    assert.equal(sched.status, 409);
  });

  it('a date not shared with the client stays off the portal', async () => {
    const c2 = await post(`/api/v1/matters/${matterId}/court/cases`, {
      court: 'COA',
      courtName: 'Court of Appeal, Lagos Division',
      suitNumber: 'CA/L/99/2027',
      ourSide: 'RESPONDENT',
    });
    assert.equal(c2.status, 201, JSON.stringify(c2.body));
    const h = await post(`/api/v1/matters/${matterId}/court/cases/${c2.body.caseId}/hearings`, {
      date: addCalendarDays(today, 40),
      purpose: 'MOTION',
      shareWithClient: false,
    });
    assert.equal(h.status, 201, JSON.stringify(h.body));
    const view = await get(`/api/v1/portal/matters/${matterId}`, clientAuth);
    assert.ok(!view.body.courtDates.some((d) => d.id === h.body.hearingId));

    const vac = await post(`/api/v1/matters/${matterId}/court/hearings/${h.body.hearingId}/vacate`, { reason: 'Motion withdrawn by consent' });
    assert.equal(vac.status, 201, JSON.stringify(vac.body));
  });

  it('audit fixes: court dates stay in step, suit numbers stay unique, departed counsel never blocks saving', async () => {
    const c3 = await post(`/api/v1/matters/${matterId}/court/cases`, {
      court: 'FHC',
      courtName: 'Federal High Court, Lagos',
      suitNumber: 'FHC/L/CS/77/2026',
      ourSide: 'DEFENDANT',
      firstHearing: { date: yesterday, purpose: 'MENTION', appearingUserId: paralegalId },
    });
    assert.equal(c3.status, 201, JSON.stringify(c3.body));
    const hearingOb = (await adminPool.query('SELECT obligation_id FROM court_hearings WHERE id = $1', [c3.body.hearingId])).rows[0].obligation_id;

    // The court date's reminder can't be cancelled or moved behind the diary's back.
    const cancel = await post(`/api/v1/matters/${matterId}/obligations/${hearingOb}/cancel`, { reason: 'Trying to cancel a court date' });
    assert.equal(cancel.status, 409);
    const move = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/obligations/${hearingOb}`, {
      method: 'PATCH',
      headers: auth,
      body: { dueDateIso: new Date(Date.now() + 9 * 86_400_000).toISOString() },
    });
    assert.equal(move.status, 409);

    // Renaming a case to another case's suit number is refused cleanly.
    const clash = await apiFetch(baseUrl, `/api/v1/matters/${matterId}/court/cases/${c3.body.caseId}`, {
      method: 'PATCH',
      headers: auth,
      body: { suitNumber: 'ID/1234/2026' },
    });
    assert.equal(clash.status, 409);

    // Last time's counsel has left: the next date falls to the person recording.
    await adminPool.query('UPDATE tenant_members SET is_active = false WHERE user_id = $1', [paralegalId]);
    try {
      const res = await post(`/api/v1/matters/${matterId}/court/hearings/${c3.body.hearingId}/outcome`, {
        outcome: 'ADJOURNED',
        nextHearing: { date: addCalendarDays(today, 21), purpose: 'HEARING' },
        deadlines: [{ ruleId: 'FHC_DEFENCE', startDate: today }],
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const partnerId = (await adminPool.query("SELECT id FROM users WHERE email = 'amina@bellochambers.ng'")).rows[0].id;
      const next = (await adminPool.query('SELECT appearing_user_id FROM court_hearings WHERE id = $1', [res.body.nextHearingId])).rows[0];
      assert.equal(next.appearing_user_id, partnerId);
      const dl = (await adminPool.query('SELECT responsible_user_id FROM obligations WHERE id = $1', [res.body.deadlines[0].obligationId])).rows[0];
      assert.equal(dl.responsible_user_id, partnerId);
      // One client update for the adjournment, not a second "court date" line.
      const events = await adminPool.query(
        "SELECT event_type FROM timeline_events WHERE matter_id = $1 AND occurred_at > now() - interval '1 minute' AND summary LIKE '%FHC/L/CS/77/2026%'",
        [matterId],
      );
      assert.deepEqual(events.rows.map((e) => e.event_type).sort(), ['COURT_CASE_ADDED', 'COURT_DATE_SET', 'COURT_OUTCOME'], 'case, first date and outcome only');
    } finally {
      await adminPool.query('UPDATE tenant_members SET is_active = true WHERE user_id = $1', [paralegalId]);
    }
  });

  it('keeps firms apart and keeps court history from being deleted', async () => {
    assert.equal((await get(`/api/v1/matters/${matterId}/court`, otherFirmAuth)).status, 404);
    const list = await get('/api/v1/court/cause-list', otherFirmAuth);
    assert.equal(list.body.hearings.length + list.body.outcomeMissing.length, 0);
    assert.equal(
      (await post(`/api/v1/matters/${matterId}/court/hearings/${firstHearingId}/vacate`, { reason: 'Trying across firms' }, otherFirmAuth)).status,
      404,
    );
    assert.equal((await get(`/api/v1/matters/${otherMatterId}/court`)).status, 404);

    const appPool = createPgPool(process.env.DATABASE_URL);
    try {
      await assert.rejects(appPool.query('DELETE FROM court_hearings'), /permission denied/);
      await assert.rejects(appPool.query('DELETE FROM court_cases'), /permission denied/);
    } finally {
      await appPool.end();
    }
  });
});
