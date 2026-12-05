// Obligation & deadline engine, durable reminder outbox, and fee ledger.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool, withWorkspaceContext } from '../../packages/db/dist/index.js';

const DAY = 86_400_000;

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

describe('LegalOS obligation engine, reminders and fees', () => {
  let tmpRoot;
  let pgCluster;
  let app;
  let baseUrl;
  let adminPool;
  let appPool;
  let engine;
  let emailTransport;
  let firm;
  let auth;
  let partner;
  let partnerAuth;
  let paralegal;
  let paralegalAuth;
  let matter;
  let otherMatter;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const patch = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'PATCH', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const outboxFor = async (obligationId) =>
    (
      await adminPool.query(
        `SELECT channel, kind, offset_days, status, attempts, recipient_address, scheduled_for, last_error
           FROM reminder_outbox WHERE obligation_id = $1 ORDER BY scheduled_for, channel`,
        [obligationId],
      )
    ).rows;
  const createObligation = (body, matterId = matter) =>
    post(`/api/v1/matters/${matterId}/obligations`, {
      obligationType: 'FILING',
      ...body,
    });

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-oblig-'));
    const pgPort = await getFreePort();
    pgCluster = startTestCluster({ tmpRoot, port: pgPort });
    const bootstrapPool = createPgPool(`postgresql://postgres@127.0.0.1:${pgPort}/postgres`);
    await bootstrapPool.query('CREATE DATABASE legalos');
    await bootstrapPool.end();

    process.env.REMINDER_SWEEP_INTERVAL_MS = '0'; // drive the worker by hand
    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(tmpRoot, 'intake-quarantine');

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    const { ReminderEngineService } = await import('../../apps/api/dist/obligations/obligations.module.js');
    const { InfrastructureService } = await import('../../apps/api/dist/security/security.module.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    engine = app.get(ReminderEngineService);
    emailTransport = app.get(InfrastructureService).notifications.transportFor('EMAIL');
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    appPool = createPgPool(process.env.DATABASE_URL);

    const reg = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Balogun Chambers',
        enabledModules: ['PROPERTY', 'CONTRACTS'],
        requireMfaStepUp: false,
        adminFullName: 'Kunle Balogun',
        adminEmail: 'kunle@balogunchambers.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201);
    firm = reg.body;
    auth = { Authorization: `Bearer ${firm.accessToken}` };

    const invite = async (email, staffRole) => {
      const res = await post('/api/v1/auth/staff/invite', {
        email,
        fullName: `Staff ${staffRole}`,
        password: 'InvitedStaffPass!2026',
        staffRole,
      });
      assert.equal(res.status, 201);
      const login = await post(
        '/api/v1/auth/login-workspace',
        { email, password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(res.body.totpSecretBase32) },
        {},
      );
      assert.equal(login.status, 201);
      return { ...res.body, ...login.body };
    };
    partner = await invite('amaka@balogunchambers.ng', 'PARTNER');
    partnerAuth = { Authorization: `Bearer ${partner.accessToken}` };
    paralegal = await invite('yemi@balogunchambers.ng', 'PARALEGAL');
    paralegalAuth = { Authorization: `Bearer ${paralegal.accessToken}` };

    const m = await post('/api/v1/matters', { title: 'Ajah Estate Purchase', referenceCode: 'BC-PROP-01', module: 'PROPERTY' });
    assert.equal(m.status, 201);
    matter = m.body.matterId;
    const m2 = await post('/api/v1/matters', { title: 'Other matter', referenceCode: 'BC-PROP-02', module: 'PROPERTY' });
    otherMatter = m2.body.matterId;
  });

  after(async () => {
    if (appPool) await appPool.end().catch(() => {});
    if (adminPool) await adminPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.REMINDER_SWEEP_INTERVAL_MS;
  });

  it('schedules reminders per channel and offset, with a catch-up and skips SMS without a phone', async () => {
    const due = new Date(Date.now() + 10 * DAY);
    const res = await createObligation({
      title: 'File Form CAC 7',
      dueDateIso: due.toISOString(),
      reminderChannels: ['EMAIL', 'SMS'],
      reminderOffsetsDays: [30, 7, 1],
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'ACTIVE');
    assert.equal(res.body.remindersQueued, 3); // catch-up (30d already passed), 7d, 1d
    assert.equal(res.body.remindersSkippedNoAddress, 3);
    const rows = await outboxFor(res.body.obligationId);
    assert.deepEqual(
      rows.filter((r) => r.channel === 'EMAIL').map((r) => [r.offset_days, r.status]),
      [[null, 'PENDING'], [7, 'PENDING'], [1, 'PENDING']],
    );
    assert.ok(rows.filter((r) => r.channel === 'SMS').every((r) => r.status === 'SKIPPED' && r.last_error === 'NO_PHONE_ON_FILE'));

    // Worker sends only what is due, once.
    const before = emailTransport.sent.length;
    const run1 = await engine.runOnce(new Date());
    assert.equal(run1.sent, 1);
    assert.equal(emailTransport.sent.length, before + 1);
    assert.equal(emailTransport.sent.at(-1).to, 'kunle@balogunchambers.ng');
    assert.match(emailTransport.sent.at(-1).subject, /File Form CAC 7 \[BC-PROP-01\]/);
    assert.equal((await engine.runOnce(new Date())).sent, 0);

    // Four days later the 7-day reminder is due.
    const run2 = await engine.runOnce(new Date(Date.now() + 4 * DAY));
    assert.equal(run2.sent, 1);
    assert.match(emailTransport.sent.at(-1).body, /due in 6 days|due in 7 days/);

    // Editing the title only must not resend anything already sent.
    const edit = await patch(`/api/v1/matters/${matter}/obligations/${res.body.obligationId}`, { title: 'File Form CAC 7 (amended)' });
    assert.equal(edit.status, 200);
    const afterEdit = (await outboxFor(res.body.obligationId)).filter((r) => r.channel === 'EMAIL');
    assert.deepEqual(afterEdit.map((r) => r.status), ['SENT', 'SENT', 'PENDING']);

    // Adding a phone and touching the obligation revives the SMS reminders.
    const phone = await patch('/api/v1/auth/profile/phone', { phoneE164: '+234 803 123 4567' });
    assert.equal(phone.status, 200);
    assert.equal(phone.body.phoneE164, '+2348031234567');
    const badPhone = await patch('/api/v1/auth/profile/phone', { phoneE164: '0803' });
    assert.equal(badPhone.status, 400);

    // Moving the due date reschedules: old pending rows cancelled, new set queued.
    const moved = await patch(`/api/v1/matters/${matter}/obligations/${res.body.obligationId}`, {
      dueDateIso: new Date(Date.now() + 40 * DAY).toISOString(),
    });
    assert.equal(moved.status, 200);
    const rows2 = await outboxFor(res.body.obligationId);
    const pendingSms = rows2.filter((r) => r.channel === 'SMS' && r.status === 'PENDING');
    assert.equal(pendingSms.length, 3); // 30d, 7d, 1d for the new date
    assert.ok(pendingSms.every((r) => r.recipient_address === '+2348031234567'));
    assert.ok(rows2.some((r) => r.status === 'CANCELLED' && r.last_error === 'RESCHEDULED'));
  });

  it('flips past-due obligations to OVERDUE and sends one overdue notice', async () => {
    const res = await createObligation({
      title: 'Pay ground rent',
      obligationType: 'PAYMENT_TERM',
      dueDateIso: new Date(Date.now() + 2 * DAY).toISOString(),
      reminderOffsetsDays: [1],
    });
    assert.equal(res.status, 201);
    const later = new Date(Date.now() + 3 * DAY);
    const run = await engine.runOnce(later);
    assert.ok(run.markedOverdue >= 1);
    const ob = await adminPool.query('SELECT status FROM obligations WHERE id = $1', [res.body.obligationId]);
    assert.equal(ob.rows[0].status, 'OVERDUE');
    const rows = await outboxFor(res.body.obligationId);
    const overdue = rows.filter((r) => r.kind === 'OVERDUE');
    assert.equal(overdue.length, 1);
    assert.equal(overdue[0].status, 'SENT');
    assert.ok(emailTransport.sent.some((m) => /^OVERDUE: Pay ground rent/.test(m.subject)));
    // Re-running does not send a second overdue notice.
    await engine.runOnce(later);
    assert.equal((await outboxFor(res.body.obligationId)).filter((r) => r.kind === 'OVERDUE').length, 1);

    // Rescheduling into the future makes it ACTIVE again.
    const resched = await patch(`/api/v1/matters/${matter}/obligations/${res.body.obligationId}`, {
      dueDateIso: new Date(Date.now() + 15 * DAY).toISOString(),
    });
    assert.equal(resched.body.status, 'ACTIVE');
  });

  it('fulfilling or cancelling closes the obligation and its pending reminders', async () => {
    const doc = await post(`/api/v1/matters/${matter}/documents`, {
      title: 'Filing receipt',
      fileName: 'receipt.pdf',
      mimeType: 'application/pdf',
      contentBase64: pdf('CAC filing receipt'),
    });
    const otherDoc = await post(`/api/v1/matters/${otherMatter}/documents`, {
      title: 'Unrelated',
      fileName: 'x.pdf',
      mimeType: 'application/pdf',
      contentBase64: pdf('unrelated'),
    });
    const res = await createObligation({ title: 'Annual return', dueDateIso: new Date(Date.now() + 20 * DAY).toISOString() });
    const id = res.body.obligationId;

    const wrongEvidence = await post(`/api/v1/matters/${matter}/obligations/${id}/fulfil`, {
      evidenceDocumentVersionId: otherDoc.body.versionId,
    });
    assert.equal(wrongEvidence.status, 400);

    const done = await post(`/api/v1/matters/${matter}/obligations/${id}/fulfil`, {
      evidenceDocumentVersionId: doc.body.versionId,
      note: 'Filed at CAC portal',
    });
    assert.equal(done.status, 201);
    assert.ok(done.body.remindersCancelled >= 1);
    assert.ok((await outboxFor(id)).every((r) => r.status !== 'PENDING'));
    assert.equal((await post(`/api/v1/matters/${matter}/obligations/${id}/fulfil`, {})).status, 409);
    assert.equal((await patch(`/api/v1/matters/${matter}/obligations/${id}`, { title: 'Changed' })).status, 409);

    const c = await createObligation({ title: 'Withdrawn filing', dueDateIso: new Date(Date.now() + 20 * DAY).toISOString() });
    assert.equal((await post(`/api/v1/matters/${matter}/obligations/${c.body.obligationId}/cancel`, { reason: 'no' })).status, 400);
    const cancelled = await post(`/api/v1/matters/${matter}/obligations/${c.body.obligationId}/cancel`, {
      reason: 'Client withdrew instruction',
    });
    assert.equal(cancelled.status, 201);
    assert.equal(cancelled.body.status, 'CANCELLED');
  });

  it('retries failed deliveries with backoff', async () => {
    const res = await createObligation({
      title: 'Serve notice',
      dueDateIso: new Date(Date.now() + 3 * DAY).toISOString(),
      reminderOffsetsDays: [7],
    });
    emailTransport.failNext(1);
    const now = new Date();
    const run = await engine.runOnce(now);
    assert.equal(run.retrying, 1);
    let row = (await outboxFor(res.body.obligationId))[0];
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 1);
    assert.equal(row.last_error, 'SIMULATED_TRANSPORT_FAILURE');
    assert.ok(new Date(row.scheduled_for).getTime() >= now.getTime() + 4 * 60_000);
    const run2 = await engine.runOnce(new Date(now.getTime() + 6 * 60_000));
    assert.equal(run2.sent, 1);
    row = (await outboxFor(res.body.obligationId))[0];
    assert.equal(row.status, 'SENT');
  });

  it('only eligible staff can be responsible, and ethical walls stop their reminders', async () => {
    const res = await createObligation({
      title: 'Governor consent application',
      obligationType: 'CONSENT_EXPIRY',
      dueDateIso: new Date(Date.now() + 60 * DAY).toISOString(),
      responsibleUserId: partner.userId,
    });
    assert.equal(res.status, 201);
    assert.ok((await outboxFor(res.body.obligationId)).every((r) => r.status === 'PENDING'));

    const wall = await post(`/api/v1/matters/${matter}/ethical-walls`, {
      excludedUserId: partner.userId,
      reason: 'Conflict discovered on intake',
    });
    assert.equal(wall.status, 201);
    const rows = await outboxFor(res.body.obligationId);
    assert.ok(rows.every((r) => r.status === 'CANCELLED' && r.last_error === 'RECIPIENT_WALLED_OFF'));

    const blocked = await createObligation({
      title: 'Assign to walled partner',
      dueDateIso: new Date(Date.now() + 60 * DAY).toISOString(),
      responsibleUserId: partner.userId,
    });
    assert.equal(blocked.status, 400);
    const stranger = await createObligation({
      title: 'Assign to someone outside the firm',
      dueDateIso: new Date(Date.now() + 60 * DAY).toISOString(),
      responsibleUserId: '00000000-0000-4000-8000-000000000000',
    });
    assert.equal(stranger.status, 400);
  });

  it('deadline register lists obligations the caller can see, soonest first', async () => {
    const restricted = await post('/api/v1/matters', {
      title: 'Restricted share sale',
      referenceCode: 'BC-CON-09',
      module: 'CONTRACTS',
      isRestricted: true,
    });
    await createObligation(
      { title: 'Restricted deadline', dueDateIso: new Date(Date.now() + 5 * DAY).toISOString() },
      restricted.body.matterId,
    );

    const mine = await get('/api/v1/obligations?dueWithinDays=30');
    assert.equal(mine.status, 200);
    const due = mine.body.obligations.map((o) => o.dueDate);
    assert.deepEqual([...due].sort(), due);
    assert.ok(mine.body.obligations.some((o) => o.title === 'Restricted deadline' && o.daysRemaining >= 4));
    assert.ok(mine.body.obligations.every((o) => new Date(o.dueDate).getTime() <= Date.now() + 30 * DAY));

    const theirs = await get('/api/v1/obligations', paralegalAuth);
    assert.equal(theirs.status, 200);
    assert.ok(!theirs.body.obligations.some((o) => o.title === 'Restricted deadline'));
    assert.ok(theirs.body.obligations.length > 0);

    const overdueOnly = await get('/api/v1/obligations?status=OVERDUE');
    assert.ok(overdueOnly.body.obligations.every((o) => o.status === 'OVERDUE'));
    assert.equal((await get('/api/v1/obligations?status=LATE')).status, 400);
  });

  it('verified AI obligations go into the durable outbox instead of firing inline', async () => {
    const doc = await post(`/api/v1/matters/${matter}/documents`, {
      title: 'Deed of assignment',
      fileName: 'deed.pdf',
      mimeType: 'application/pdf',
      contentBase64: pdf('Deed requiring consent by 2027-01-15'),
    });
    assert.equal(doc.status, 201);
    const due = new Date(Date.now() + 45 * DAY).toISOString();
    const review = await post(
      `/api/v1/matters/${matter}/ai-extractions/${doc.body.aiExtraction.id}/review`,
      {
        decision: 'EDITED_AND_VERIFIED',
        approvedObligations: [
          { title: 'Obtain Governor consent', dueDateIso: due, obligationType: 'CONSENT_EXPIRY', reminderChannels: ['EMAIL'] },
        ],
      },
    );
    assert.equal(review.status, 201);
    const ob = await adminPool.query(
      `SELECT id, responsible_user_id FROM obligations WHERE source_ai_extraction_id = $1`,
      [doc.body.aiExtraction.id],
    );
    assert.equal(ob.rows.length, 1);
    assert.equal(ob.rows[0].responsible_user_id, firm.user.id);
    const rows = await outboxFor(ob.rows[0].id);
    assert.deepEqual(rows.map((r) => r.offset_days), [30, 7, 1]);
  });

  it('records fees, enforces status flow and keeps amounts immutable', async () => {
    const time = await post(
      `/api/v1/matters/${matter}/fees`,
      { entryType: 'TIME', description: 'Search at Lands Registry', workDate: '2026-12-01', minutes: 90, hourlyRateMinor: 5_000_000 },
      paralegalAuth,
    );
    assert.equal(time.status, 201);
    assert.equal(time.body.amountMinor, 7_500_000);
    assert.equal(time.body.currency, 'NGN');
    assert.equal((await get(`/api/v1/matters/${matter}/fees`, paralegalAuth)).status, 403);
    assert.equal(
      (await patch(`/api/v1/matters/${matter}/fees/${time.body.feeEntryId}/status`, { status: 'INVOICED', invoiceReference: 'X' }, paralegalAuth)).status,
      403,
    );

    const fixed = await post(`/api/v1/matters/${matter}/fees`, {
      entryType: 'FIXED_FEE',
      description: 'Professional fee - conveyancing',
      workDate: '2026-12-02',
      amountMinor: 150_000_000,
    });
    const otherDoc = await post(`/api/v1/matters/${otherMatter}/documents`, {
      title: 'Receipt elsewhere',
      fileName: 'r.pdf',
      mimeType: 'application/pdf',
      contentBase64: pdf('receipt elsewhere'),
    });
    const badDisb = await post(`/api/v1/matters/${matter}/fees`, {
      entryType: 'DISBURSEMENT',
      description: 'Search fee',
      workDate: '2026-12-02',
      amountMinor: 2_500_000,
      receiptDocumentVersionId: otherDoc.body.versionId,
    });
    assert.equal(badDisb.status, 400);
    const nonBillable = await post(`/api/v1/matters/${matter}/fees`, {
      entryType: 'TIME',
      description: 'Internal review',
      workDate: '2026-12-03',
      minutes: 30,
      hourlyRateMinor: 6_000_000,
      billable: false,
    });
    assert.equal(nonBillable.status, 201);
    assert.equal((await post(`/api/v1/matters/${matter}/fees`, { entryType: 'TIME', description: 'x', workDate: '2026-12-03' })).status, 400);

    const status = (id, body) => patch(`/api/v1/matters/${matter}/fees/${id}/status`, body);
    assert.equal((await status(fixed.body.feeEntryId, { status: 'INVOICED' })).status, 400);
    assert.equal((await status(fixed.body.feeEntryId, { status: 'PAID' })).status, 409);
    assert.equal((await status(fixed.body.feeEntryId, { status: 'INVOICED', invoiceReference: 'INV-2026-031' })).status, 200);
    assert.equal((await status(fixed.body.feeEntryId, { status: 'PAID' })).status, 200);
    assert.equal((await status(fixed.body.feeEntryId, { status: 'WRITTEN_OFF', note: 'oops' })).status, 409);

    const list = await get(`/api/v1/matters/${matter}/fees`, partnerAuth);
    // Partner was walled off this matter in an earlier test.
    assert.equal(list.status, 404);
    const mpList = await get(`/api/v1/matters/${matter}/fees`);
    assert.equal(mpList.status, 200);
    assert.equal(mpList.body.totals.PAID, 150_000_000);
    assert.equal(mpList.body.totals.UNBILLED, 7_500_000);
    assert.equal(mpList.body.totals.nonBillable, 3_000_000);
    assert.equal(mpList.body.totals.outstandingMinor, 7_500_000);
    assert.equal(mpList.body.totals.billableMinutes, 90);
    assert.equal(mpList.body.entries.length, 3);

    // Amounts cannot be edited and rows cannot be deleted, even with direct SQL as the app role.
    await assert.rejects(
      withWorkspaceContext(appPool, { tenantId: firm.tenant.id, userId: firm.user.id }, (c) =>
        c.query('UPDATE fee_entries SET amount_minor = 1 WHERE id = $1', [time.body.feeEntryId]),
      ),
      /FEE_ENTRY_IMMUTABLE/,
    );
    await assert.rejects(
      withWorkspaceContext(appPool, { tenantId: firm.tenant.id, userId: firm.user.id }, (c) =>
        c.query('DELETE FROM fee_entries WHERE id = $1', [time.body.feeEntryId]),
      ),
      /permission denied/,
    );
  });
});
