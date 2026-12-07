// Contracts module: templates, AI key terms with human review, renewal and
// expiry deadlines, the contracts register, and the lifecycle worker.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool } from '../../packages/db/dist/index.js';

const DAY = 86_400_000;
// Lagos calendar date (UTC+1), matching how the API counts days.
const isoDay = (ms) => new Date(ms + 3600_000).toISOString().slice(0, 10);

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

const TEMPLATE_V1 = `FACILITY MANAGEMENT AGREEMENT

This Agreement is made BETWEEN {{client_name}} (the Client) and {{counterparty_name}} (the Contractor).
The Commencement Date shall be {{commencement_date}}. This Agreement shall continue for a term of one (1) year
and shall thereafter automatically renew for successive periods of one (1) year unless either party gives
not less than sixty (60) days written notice. The contract sum is NGN {{contract_sum}}.
This Agreement shall be governed by the laws of the Federal Republic of Nigeria.`;

describe('LegalOS Contracts module', () => {
  let tmpRoot;
  let pgCluster;
  let app;
  let baseUrl;
  let adminPool;
  let lifecycle;
  let firm;
  let auth;
  let paralegalAuth;
  let contractsMatter;
  let propertyMatter;
  let templateV1;
  let templateV2;
  let fmContract;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const patch = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'PATCH', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const obligation = async (id) =>
    (await adminPool.query('SELECT id, title, status, due_date FROM obligations WHERE id = $1', [id])).rows[0];

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-contracts-'));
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

    const { createLegalOsApp } = await import('../../apps/api/dist/main.js');
    const { ContractLifecycleService } = await import('../../apps/api/dist/contracts/contracts.module.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    lifecycle = app.get(ContractLifecycleService);
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);

    const reg = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Adeyemi Commercial Law',
        enabledModules: ['PROPERTY', 'CONTRACTS'],
        requireMfaStepUp: false,
        adminFullName: 'Tola Adeyemi',
        adminEmail: 'tola@adeyemilaw.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201);
    firm = reg.body;
    auth = { Authorization: `Bearer ${firm.accessToken}` };

    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'segun@adeyemilaw.ng',
      fullName: 'Segun Paralegal',
      password: 'InvitedStaffPass!2026',
      staffRole: 'PARALEGAL',
    });
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email: 'segun@adeyemilaw.ng', password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    paralegalAuth = { Authorization: `Bearer ${login.body.accessToken}` };

    const cm = await post('/api/v1/matters', { title: 'Banana Island FM', referenceCode: 'ACL-CON-01', module: 'CONTRACTS' });
    assert.equal(cm.status, 201);
    contractsMatter = cm.body.matterId;
    const pm = await post('/api/v1/matters', { title: 'Plot 7 Lekki', referenceCode: 'ACL-PROP-01', module: 'PROPERTY' });
    propertyMatter = pm.body.matterId;
  });

  after(async () => {
    if (adminPool) await adminPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.REMINDER_SWEEP_INTERVAL_MS;
    delete process.env.CONTRACT_SWEEP_INTERVAL_MS;
  });

  it('manages versioned templates and drafts contracts from them into the vault', async () => {
    assert.equal(
      (await post('/api/v1/contract-templates', { name: 'FM', contractType: 'FACILITY_MANAGEMENT', body: TEMPLATE_V1 }, paralegalAuth)).status,
      403,
    );
    const t1 = await post('/api/v1/contract-templates', {
      name: 'Facility management (standard)',
      contractType: 'FACILITY_MANAGEMENT',
      body: TEMPLATE_V1,
    });
    assert.equal(t1.status, 201);
    templateV1 = t1.body;
    assert.deepEqual(templateV1.placeholders, ['client_name', 'counterparty_name', 'commencement_date', 'contract_sum']);

    const t2 = await post(`/api/v1/contract-templates/${templateV1.id}/versions`, {
      body: TEMPLATE_V1.replace('sixty (60)', 'ninety (90)'),
    });
    assert.equal(t2.status, 201);
    templateV2 = t2.body;
    assert.equal(templateV2.version, 2);
    const list = await get('/api/v1/contract-templates', paralegalAuth);
    assert.deepEqual(list.body.templates.map((t) => t.version), [2]);

    const stale = await post(`/api/v1/matters/${contractsMatter}/contracts/from-template`, {
      templateId: templateV1.id,
      title: 'FM Agreement',
      counterpartyName: 'CleanSweep Services Ltd',
      values: {},
    });
    assert.equal(stale.status, 409);

    const missing = await post(`/api/v1/matters/${contractsMatter}/contracts/from-template`, {
      templateId: templateV2.id,
      title: 'FM Agreement',
      counterpartyName: 'CleanSweep Services Ltd',
      values: { client_name: 'Banana Island Holdings Limited' },
    });
    assert.equal(missing.status, 400);
    assert.match(String(missing.body.message), /commencement_date, contract_sum/);

    const onProperty = await post(`/api/v1/matters/${propertyMatter}/contracts/from-template`, {
      templateId: templateV2.id,
      title: 'Wrong matter',
      counterpartyName: 'X Ltd',
      values: {},
    });
    assert.equal(onProperty.status, 400);
    assert.match(String(onProperty.body.message), /MATTER_NOT_CONTRACTS_MODULE/);

    const commencement = isoDay(Date.now() + 10 * DAY);
    const draft = await post(
      `/api/v1/matters/${contractsMatter}/contracts/from-template`,
      {
        templateId: templateV2.id,
        title: 'FM Agreement',
        counterpartyName: 'CleanSweep Services Ltd',
        values: {
          client_name: 'Banana Island Holdings Limited',
          commencement_date: commencement,
          contract_sum: '24,000,000.00',
        },
      },
      paralegalAuth,
    );
    assert.equal(draft.status, 201);
    fmContract = draft.body;
    assert.equal(fmContract.status, 'DRAFT');
    assert.equal(fmContract.contractType, 'FACILITY_MANAGEMENT');
    assert.equal(fmContract.templateId, templateV2.id);
    const doc = await adminPool.query(
      `SELECT d.category, v.mime_type FROM documents d JOIN document_versions v ON v.document_id = d.id WHERE d.id = $1`,
      [fmContract.documentId],
    );
    assert.deepEqual(doc.rows[0], { category: 'COMMERCIAL_CONTRACT', mime_type: 'text/plain' });
  });

  it('proposes key terms by AI but applies them only after human review', async () => {
    const base = `/api/v1/matters/${contractsMatter}/contracts/${fmContract.id}`;
    const extract = await post(`${base}/key-terms/extract`, {}, paralegalAuth);
    assert.equal(extract.status, 201);
    const p = extract.body.proposedKeyTerms;
    assert.equal(p.autoRenews, true);
    assert.equal(p.noticePeriodDays, 90);
    assert.equal(p.renewalTermMonths, 12);
    assert.equal(p.contractValueMinor, 2_400_000_000);
    assert.equal(p.governingLaw, 'Federal Republic of Nigeria');
    assert.deepEqual(p.parties, ['Banana Island Holdings Limited', 'CleanSweep Services Ltd']);

    // Nothing applied yet, and activation is blocked until review.
    const before = await get(base);
    assert.equal(before.body.effectiveDate, null);
    assert.equal(before.body.keyTermsStatus, 'PENDING_REVIEW');
    assert.equal((await post(`${base}/activate`, {})).status, 409);
    assert.equal((await post(`${base}/activate`, {}, paralegalAuth)).status, 403);
    assert.equal((await post(`${base}/key-terms/review`, { decision: 'VERIFIED' }, paralegalAuth)).status, 403);

    const review = await post(`${base}/key-terms/review`, { decision: 'VERIFIED', reviewerNotes: 'Checked clause 2 and 14' });
    assert.equal(review.status, 201);
    assert.equal(review.body.keyTermsStatus, 'VERIFIED');
    assert.equal(review.body.effectiveDate, p.effectiveDate);
    assert.equal(review.body.expiryDate, p.expiryDate);
    assert.equal(review.body.autoRenews, true);
    assert.equal(review.body.noticePeriodDays, 90);
    assert.equal(review.body.contractValueMinor, 2_400_000_000);
    assert.equal((await post(`${base}/key-terms/review`, { decision: 'VERIFIED' })).status, 409);
  });

  it('activation arms expiry and notice deadlines that follow later edits', async () => {
    const base = `/api/v1/matters/${contractsMatter}/contracts/${fmContract.id}`;
    const act = await post(`${base}/activate`, {});
    assert.equal(act.status, 201);
    assert.equal(act.body.status, 'ACTIVE');
    const expiryOb = await obligation(act.body.expiryObligationId);
    const noticeOb = await obligation(act.body.noticeObligationId);
    assert.match(expiryOb.title, /^Auto-renews: FM Agreement/);
    assert.equal(isoDay(new Date(expiryOb.due_date).getTime()), act.body.expiryDate);
    assert.equal(isoDay(new Date(noticeOb.due_date).getTime()), act.body.noticeDeadline);
    const outbox = await adminPool.query('SELECT count(*)::int AS n FROM reminder_outbox WHERE obligation_id = $1', [expiryOb.id]);
    assert.equal(outbox.rows[0].n, 3); // 90 / 30 / 7 days before expiry

    // The deadlines appear in the firm-wide obligation register too.
    const reg = await get('/api/v1/obligations?dueWithinDays=400');
    assert.ok(reg.body.obligations.some((o) => o.id === noticeOb.id));

    // Moving the expiry moves the same obligations rather than creating new ones.
    const newExpiry = isoDay(Date.now() + 200 * DAY);
    const moved = await patch(base, { expiryDate: newExpiry, noticePeriodDays: 30 });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.expiryObligationId, expiryOb.id);
    assert.equal(isoDay(new Date((await obligation(expiryOb.id)).due_date).getTime()), newExpiry);
    assert.equal(
      isoDay(new Date((await obligation(noticeOb.id)).due_date).getTime()),
      isoDay(Date.parse(`${newExpiry}T00:00:00Z`) - 30 * DAY),
    );
    assert.equal((await patch(base, { expiryDate: isoDay(Date.now() - 5 * DAY) })).status, 400);
  });

  it('auto-renews or expires contracts once their date passes', async () => {
    const base = `/api/v1/matters/${contractsMatter}/contracts`;
    const plain = await post(base, {
      title: 'Short consultancy',
      contractType: 'SERVICE_AGREEMENT',
      counterpartyName: 'Advisory Partners',
      effectiveDate: isoDay(Date.now() - 300 * DAY),
      expiryDate: isoDay(Date.now() + 5 * DAY),
      noticePeriodDays: 14,
    });
    assert.equal(plain.status, 201);
    const plainActive = await post(`${base}/${plain.body.id}/activate`, {});
    assert.equal(plainActive.status, 201);

    const rolling = await post(base, {
      title: 'Generator maintenance',
      contractType: 'SUPPLY_AGREEMENT',
      counterpartyName: 'PowerGen Nigeria',
      effectiveDate: isoDay(Date.now() - 360 * DAY),
      expiryDate: isoDay(Date.now() + 5 * DAY),
      autoRenews: true,
      renewalTermMonths: 12,
    });
    const rollingActive = await post(`${base}/${rolling.body.id}/activate`, {});
    assert.equal(rollingActive.status, 201);
    const oldExpiryOb = rollingActive.body.expiryObligationId;

    const result = await lifecycle.runOnce(new Date(Date.now() + 7 * DAY));
    assert.ok(result.expired >= 1);
    assert.ok(result.renewed >= 1);

    const expired = await get(`${base}/${plain.body.id}`);
    assert.equal(expired.body.status, 'EXPIRED');
    assert.equal((await obligation(plainActive.body.expiryObligationId)).status, 'FULFILLED');
    assert.equal((await obligation(plainActive.body.noticeObligationId)).status, 'CANCELLED');

    const renewed = await get(`${base}/${rolling.body.id}`);
    assert.equal(renewed.body.status, 'ACTIVE');
    assert.equal(renewed.body.renewalCount, 1);
    const prevExpiry = rollingActive.body.expiryDate;
    const expected = new Date(`${prevExpiry}T00:00:00Z`);
    expected.setUTCFullYear(expected.getUTCFullYear() + 1);
    assert.equal(renewed.body.expiryDate, isoDay(expected.getTime()));
    assert.notEqual(renewed.body.expiryObligationId, oldExpiryOb);
    assert.equal((await obligation(oldExpiryOb)).status, 'FULFILLED');
    assert.equal((await obligation(renewed.body.expiryObligationId)).status, 'ACTIVE');

    // System actions are on the tamper-evident ledger and the chain is intact.
    const events = await adminPool.query(
      `SELECT action, actor_mode FROM audit_events WHERE entity_id IN ($1, $2) AND actor_mode = 'SYSTEM'`,
      [plain.body.id, rolling.body.id],
    );
    assert.deepEqual(events.rows.map((e) => e.action).sort(), ['CONTRACT_AUTO_RENEWED', 'CONTRACT_EXPIRED']);
    const verify = await get('/api/v1/auth/security/audit-verify');
    assert.equal(verify.status, 200);
    assert.equal(verify.body.verification.valid, true);

    // A second sweep the same day does nothing.
    const again = await lifecycle.runOnce(new Date(Date.now() + 7 * DAY));
    assert.deepEqual(again, { expired: 0, renewed: 0 });
  });

  it('register summarises contracts the caller can see', async () => {
    const restricted = await post('/api/v1/matters', {
      title: 'Confidential JV',
      referenceCode: 'ACL-CON-JV',
      module: 'CONTRACTS',
      isRestricted: true,
    });
    const jv = await post(`/api/v1/matters/${restricted.body.matterId}/contracts`, {
      title: 'Joint venture agreement',
      contractType: 'PARTNERSHIP',
      counterpartyName: 'Gulf Energy JV Co',
      effectiveDate: isoDay(Date.now()),
      expiryDate: isoDay(Date.now() + 60 * DAY),
    });
    assert.equal(jv.status, 201);
    await post(`/api/v1/matters/${restricted.body.matterId}/contracts/${jv.body.id}/activate`, {});

    const reg = await get('/api/v1/contracts?status=ACTIVE');
    assert.equal(reg.status, 200);
    assert.ok(reg.body.contracts.every((c) => c.status === 'ACTIVE'));
    assert.ok(reg.body.contracts.some((c) => c.title === 'Joint venture agreement' && c.daysToExpiry === 60));
    assert.ok(reg.body.summary.expiringIn90Days >= 1);
    assert.ok(reg.body.summary.autoRenewing >= 2);
    const expiries = reg.body.contracts.map((c) => c.expiryDate);
    assert.deepEqual([...expiries].sort(), expiries);

    const soon = await get('/api/v1/contracts?expiringWithinDays=90');
    assert.ok(soon.body.contracts.every((c) => c.daysToExpiry <= 90));

    const para = await get('/api/v1/contracts', paralegalAuth);
    assert.equal(para.status, 200);
    assert.ok(!para.body.contracts.some((c) => c.title === 'Joint venture agreement'));
    assert.ok(para.body.contracts.some((c) => c.title === 'FM Agreement'));
  });

  it('termination closes the contract and its deadlines', async () => {
    const base = `/api/v1/matters/${contractsMatter}/contracts/${fmContract.id}`;
    const current = await get(base);
    assert.equal((await post(`${base}/terminate`, { reason: 'no' })).status, 400);
    const term = await post(`${base}/terminate`, { reason: 'Contractor breached service levels' });
    assert.equal(term.status, 201);
    assert.equal(term.body.status, 'TERMINATED');
    assert.equal((await obligation(current.body.expiryObligationId)).status, 'CANCELLED');
    assert.equal((await obligation(current.body.noticeObligationId)).status, 'CANCELLED');
    const pending = await adminPool.query(
      `SELECT count(*)::int AS n FROM reminder_outbox WHERE obligation_id IN ($1, $2) AND status = 'PENDING'`,
      [current.body.expiryObligationId, current.body.noticeObligationId],
    );
    assert.equal(pending.rows[0].n, 0);
    assert.equal((await post(`${base}/terminate`, { reason: 'Again for good measure' })).status, 409);
    assert.equal((await patch(base, { title: 'Renamed' })).status, 409);
  });

  it('Property -> Contracts handoff carries the source document into a new contract', async () => {
    const deed = await post(`/api/v1/matters/${propertyMatter}/documents`, {
      title: 'Service charge agreement',
      fileName: 'service-charge.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from(
        'SERVICE CHARGE AGREEMENT between Lekki Estates Ltd (the Manager) and Mr Ade Okon (the Owner). ' +
          'Effective date: 2026-12-15. This Agreement shall continue for a term of two (2) years. ' +
          'The annual charge is USD 4,000.00.',
      ).toString('base64'),
    });
    assert.equal(deed.status, 201);
    const handoff = await post(`/api/v1/matters/${propertyMatter}/cross-module-handoff`, {
      targetModule: 'CONTRACTS',
      linkType: 'PROPERTY_TO_CONTRACTS',
      newMatterTitle: 'Plot 7 service charge',
      newMatterReferenceCode: 'ACL-CON-07',
      carryOverDocumentIds: [deed.body.documentId],
    });
    assert.equal(handoff.status, 201);
    const target = handoff.body.targetMatterId;
    const created = await post(`/api/v1/matters/${target}/contracts`, {
      title: 'Service charge agreement',
      contractType: 'SERVICE_AGREEMENT',
      counterpartyName: 'Lekki Estates Ltd',
      documentId: handoff.body.carriedDocumentIds[0],
    });
    assert.equal(created.status, 201);
    const extract = await post(`/api/v1/matters/${target}/contracts/${created.body.id}/key-terms/extract`, {});
    assert.equal(extract.status, 201);
    assert.equal(extract.body.proposedKeyTerms.expiryDate, '2028-12-14');
    assert.equal(extract.body.proposedKeyTerms.currency, 'USD');

    // A USD value is not applied to an NGN contract unless a lawyer enters it.
    const review = await post(`/api/v1/matters/${target}/contracts/${created.body.id}/key-terms/review`, {
      decision: 'VERIFIED',
    });
    assert.equal(review.status, 201);
    assert.equal(review.body.contractValueMinor, null);
    assert.equal(review.body.expiryDate, '2028-12-14');

    // Documents from another matter cannot be attached.
    const foreign = await post(`/api/v1/matters/${target}/contracts`, {
      title: 'Bad link',
      contractType: 'OTHER',
      counterpartyName: 'Someone',
      documentId: deed.body.documentId,
    });
    assert.equal(foreign.status, 400);
  });
});
