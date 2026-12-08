// Electronic evidence: s.84 Evidence Act certificates (drafted, locked with a
// fingerprint, withdrawn but never edited) and court bundles built from the
// Matter Vault (paginated, certificate after its exhibit, preserved back into
// the vault, frozen once final), with isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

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

async function samplePdf(pages, label) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]).drawText(`${label} page ${i + 1}`, { x: 60, y: 760, size: 14, font });
  return Buffer.from(await doc.save());
}
// 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('LegalOS electronic evidence', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, financeAuth, clientAuth, otherFirmAuth;
  let matterId, caseId, emailPdf, statementPdf, photo, docx, signedScan, certId, bundleId;
  const today = lagosToday();

  const req = (method) => (route, body, headers = auth) => apiFetch(baseUrl, route, { method, headers, body });
  const post = req('POST');
  const patch = req('PATCH');
  const del = req('DELETE');
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const ev = (suffix = '') => `/api/v1/matters/${matterId}/evidence${suffix}`;

  async function upload(title, fileName, mimeType, bytes) {
    const r = await post(`/api/v1/matters/${matterId}/documents`, {
      title,
      fileName,
      mimeType,
      category: 'CORRESPONDENCE',
      contentBase64: bytes.toString('base64'),
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.versionId;
  }

  const cert = (overrides = {}) => ({
    documentVersionIds: [emailPdf, statementPdf],
    courtCaseId: caseId,
    signatoryName: 'Adaeze Okonkwo',
    signatoryPosition: 'Head of Operations, Okoro Farms Ltd',
    activities: 'the business of Okoro Farms Ltd, including its email and banking records',
    periodFrom: '2025-01-01',
    periodTo: '2026-06-30',
    devices: 'Dell Latitude 5420 laptop and HP LaserJet Pro M404 printer',
    manner: 'The email and the bank statement were downloaded on the laptop and saved as PDF files.',
    operatedProperly: true,
    place: 'Lagos',
    ...overrides,
  });

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-evidence-'));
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
        tenantName: 'Okafor & Bello LP',
        enabledModules: ['LITIGATION'],
        requireMfaStepUp: false,
        adminFullName: 'Ngozi Okafor',
        adminEmail: 'ngozi@okaforbello.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'finance@okaforbello.ng',
      fullName: 'Kemi Finance',
      password: 'InvitedStaffPass!2026',
      staffRole: 'FINANCE',
    });
    const login = await post(
      '/api/v1/auth/login-workspace',
      { email: 'finance@okaforbello.ng', password: 'InvitedStaffPass!2026', totpCode: generateTotpCode(inv.body.totpSecretBase32) },
      {},
    );
    financeAuth = bearer(login.body.accessToken);

    const m = await post('/api/v1/matters', { title: 'Okoro Farms v. Lekki Estates', referenceCode: 'OB-LIT-07', module: 'LITIGATION' });
    matterId = m.body.matterId;
    const c = await post(`/api/v1/matters/${matterId}/court/cases`, {
      court: 'LAGOS_HC',
      courtName: 'High Court of Lagos State, Ikeja Division',
      suitNumber: 'ID/4521/2026',
      ourSide: 'CLAIMANT',
      otherSide: 'Lekki Estates Ltd',
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    caseId = c.body.caseId;

    emailPdf = await upload('Email from Lekki Estates, 3 March 2026', 'email-2026-03-03.pdf', 'application/pdf', await samplePdf(2, 'Email'));
    statementPdf = await upload('GTBank statement, March 2026', 'statement-2026-03.pdf', 'application/pdf', await samplePdf(3, 'Statement'));
    photo = await upload('Photo of the site', 'site.png', 'image/png', PNG);
    docx = await upload(
      'Draft witness statement',
      'witness.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      Buffer.from('PK\x03\x04 fake docx'),
    );
    signedScan = await upload('Signed s.84 certificate', 'cert-signed.pdf', 'application/pdf', await samplePdf(1, 'Signed'));

    const party = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'md@okorofarms.ng',
      fullName: 'Okoro Farms Ltd',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(party.status, 201, JSON.stringify(party.body));
    const cl = await post('/api/v1/auth/login-portal', { email: 'md@okorofarms.ng', password: 'ClientPortalPass!2026' }, {});
    clientAuth = bearer(cl.body.accessToken);

    const other = await post(
      '/api/v1/auth/register-tenant',
      {
        tenantName: 'Elsewhere Chambers',
        enabledModules: ['LITIGATION'],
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
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('drafts a s.84 certificate that meets every condition, and only staff who can upload may prepare one', async () => {
    assert.equal((await post(ev('/certificates'), cert(), financeAuth)).status, 403);
    assert.equal((await post(ev('/certificates'), cert({ operatedProperly: false }))).status, 400, 's.84(2)(c) needs an explanation');
    assert.equal((await post(ev('/certificates'), cert({ periodTo: '2024-01-01' }))).status, 400);
    const r = await post(ev('/certificates'), cert());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    certId = r.body.id;
    const view = await get(ev(`/certificates/${certId}`));
    assert.equal(view.status, 200);
    assert.match(view.body.text, /HIGH COURT OF LAGOS STATE, IKEJA DIVISION/);
    assert.match(view.body.text, /SUIT NO: ID\/4521\/2026/);
    assert.match(view.body.text, /Section 84\(4\) of the Evidence Act 2011/);
    for (const d of view.body.documents) assert.ok(view.body.text.includes(`SHA-256: ${d.sha256}`));
    const edited = await patch(ev(`/certificates/${certId}`), cert({ place: 'Ikeja' }));
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
  });

  it('locks the certificate once final; a signed copy is attached once; it is withdrawn, never edited', async () => {
    const fin = await post(ev(`/certificates/${certId}/finalize`));
    assert.equal(fin.status, 200, JSON.stringify(fin.body));
    const view = await get(ev(`/certificates/${certId}`));
    assert.equal(createHash('sha256').update(view.body.text).digest('hex'), fin.body.sha256);
    assert.match(view.body.text, /Dated at Ikeja/);
    assert.equal((await patch(ev(`/certificates/${certId}`), cert({ place: 'Abuja' }))).status, 409);
    assert.equal((await post(ev(`/certificates/${certId}/finalize`))).status, 409);
    await assert.rejects(
      adminPool.query(`UPDATE evidence_certificates SET final_text = 'changed' WHERE id = $1`, [certId]),
      /CERTIFICATE_FINAL/,
    );
    await assert.rejects(appPool.query('DELETE FROM evidence_certificates WHERE id = $1', [certId]), /permission denied/);
    const signed = await post(ev(`/certificates/${certId}/signed-copy`), { documentVersionId: signedScan });
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.equal((await post(ev(`/certificates/${certId}/signed-copy`), { documentVersionId: emailPdf })).status, 409);
  });

  it('builds a bundle: exhibits in order, Word files refused, certificate must be final and cover the document', async () => {
    const b = await post(ev('/bundles'), { title: "Claimant's bundle of documents", courtCaseId: caseId, exhibitPrefix: 'C', parties: 'Okoro Farms Ltd v. Lekki Estates Ltd', filedBy: 'Okafor & Bello LP, counsel to the Claimant' });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    bundleId = b.body.id;
    const add = (body) => post(ev(`/bundles/${bundleId}/items`), body);
    assert.equal((await add({ documentVersionId: docx })).status, 400, 'Word files must be saved as PDF');
    assert.equal((await add({ documentVersionId: photo, certificateId: certId })).status, 400, 'certificate does not cover the photo');
    assert.equal((await add({ documentVersionId: statementPdf, certificateId: certId, documentDate: '2026-03-31' })).status, 201);
    assert.equal((await add({ documentVersionId: emailPdf, certificateId: certId, documentDate: '2026-03-03' })).status, 201);
    assert.equal((await add({ documentVersionId: photo, description: 'Photograph of the boundary wall' })).status, 201);
    assert.equal((await add({ documentVersionId: photo })).status, 409, 'once per bundle');
    let view = await get(ev(`/bundles/${bundleId}`));
    assert.deepEqual(view.body.items.map((i) => i.label), ['C1', 'C2', 'C3']);
    assert.equal(view.body.bundle.suitNumber, 'ID/4521/2026');
    // Put the email first.
    const email = view.body.items.find((i) => i.document.versionId === emailPdf);
    assert.equal((await patch(ev(`/bundles/${bundleId}/items/${email.id}`), { move: 'UP' })).status, 200);
    view = await get(ev(`/bundles/${bundleId}`));
    assert.equal(view.body.items[0].document.versionId, emailPdf);
    // Remove and re-add the photo: numbering stays continuous.
    const ph = view.body.items.find((i) => i.document.versionId === photo);
    assert.equal((await del(ev(`/bundles/${bundleId}/items/${ph.id}`))).status, 200);
    assert.equal((await add({ documentVersionId: photo, description: 'Photograph of the boundary wall' })).status, 201);
    view = await get(ev(`/bundles/${bundleId}`));
    assert.deepEqual(view.body.items.map((i) => i.label), ['C1', 'C2', 'C3']);
  });

  it('previews as a draft, then finalises into the Matter Vault with page ranges and a manifest', async () => {
    const prev = await post(ev(`/bundles/${bundleId}/preview`));
    assert.equal(prev.status, 200, JSON.stringify(prev.body).slice(0, 300));
    assert.match(prev.body.fileName, /DRAFT/);
    const draftPdf = await PDFDocument.load(Buffer.from(prev.body.contentBase64, 'base64'));
    // cover + index + email(2) + certificate + statement(3) + photo(1) + integrity schedule
    assert.equal(draftPdf.getPageCount(), prev.body.totalPages);

    assert.equal((await post(ev(`/bundles/${bundleId}/finalize`), undefined, financeAuth)).status, 403);
    const fin = await post(ev(`/bundles/${bundleId}/finalize`));
    assert.equal(fin.status, 200, JSON.stringify(fin.body));
    const view = await get(ev(`/bundles/${bundleId}`));
    assert.equal(view.body.bundle.status, 'FINAL');
    const [c1, c2, c3] = view.body.items;
    assert.equal(c1.pageFrom, 3, 'cover and one index page come first');
    assert.equal(c1.pageTo, 4);
    assert.ok(c2.pageFrom > c1.pageTo + 1, 'the s.84 certificate follows the first exhibit it covers');
    assert.equal(c2.pageTo - c2.pageFrom, 2);
    assert.equal(c3.pageFrom, c3.pageTo);

    const dl = await get(ev(`/bundles/${bundleId}/download`));
    assert.equal(dl.status, 200);
    const bytes = Buffer.from(dl.body.contentBase64, 'base64');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), fin.body.sha256);
    assert.equal((await PDFDocument.load(bytes)).getPageCount(), fin.body.totalPages);
    // It is now an ordinary, preserved document in the Matter Vault.
    const docs = await adminPool.query('SELECT title, category FROM documents WHERE id = $1', [fin.body.outputDocumentId]);
    assert.equal(docs.rows[0].category, 'COURT_PROCESS');
    const manifest = await adminPool.query('SELECT manifest, manifest_sha256 FROM court_bundles WHERE id = $1', [bundleId]);
    assert.equal(manifest.rows[0].manifest.items.length, 3);
  });

  it('a final bundle never changes, and its certificate cannot be pulled out from under a draft', async () => {
    assert.equal((await post(ev(`/bundles/${bundleId}/items`), { documentVersionId: docx })).status, 409);
    assert.equal((await post(ev(`/bundles/${bundleId}/finalize`))).status, 409);
    await assert.rejects(adminPool.query(`UPDATE court_bundles SET title = 'x' WHERE id = $1`, [bundleId]), /BUNDLE_FINAL/);
    await assert.rejects(adminPool.query(`DELETE FROM court_bundle_items WHERE bundle_id = $1`, [bundleId]), /BUNDLE_FINAL/);

    const draft = await post(ev('/bundles'), { title: 'Supplementary bundle', exhibitPrefix: 'C' });
    await post(ev(`/bundles/${draft.body.id}/items`), { documentVersionId: emailPdf, certificateId: certId });
    assert.equal((await post(ev(`/certificates/${certId}/withdraw`), { reason: 'Wrong signatory' })).status, 409, 'used by a draft bundle');
    const item = (await get(ev(`/bundles/${draft.body.id}`))).body.items[0];
    assert.equal((await patch(ev(`/bundles/${draft.body.id}/items/${item.id}`), { certificateId: null })).status, 200);
    assert.equal((await post(ev(`/certificates/${certId}/withdraw`), { reason: 'no' })).status, 400);
    assert.equal((await post(ev(`/certificates/${certId}/withdraw`), { reason: 'Wrong signatory' })).status, 200);
    assert.equal((await post(ev(`/bundles/${draft.body.id}/items/${item.id}`), {})).status, 404);
    assert.equal(
      (await patch(ev(`/bundles/${draft.body.id}/items/${item.id}`), { certificateId: certId })).status,
      400,
      'a withdrawn certificate cannot be used',
    );
  });

  it('lists certificates and bundles firm-wide, without other firms, clients or restricted matters', async () => {
    const mine = await get('/api/v1/evidence/overview');
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    const cert = mine.body.certificates.find((c) => c.id === certId);
    assert.ok(cert, 'own certificate listed');
    assert.equal(cert.matterId, matterId);
    assert.ok(cert.matterReference, 'matter reference included');
    assert.equal(cert.status, 'WITHDRAWN');
    assert.ok(!('text' in cert) && !('inputs' in cert), 'no certificate wording in the firm list');
    const bundle = mine.body.bundles.find((b) => b.id === bundleId);
    assert.ok(bundle && bundle.status === 'FINAL' && bundle.items >= 1 && bundle.totalPages > 0, JSON.stringify(bundle));

    const other = await get('/api/v1/evidence/overview', otherFirmAuth);
    assert.equal(other.status, 200);
    assert.deepEqual(other.body, { certificates: [], bundles: [] });
    assert.ok((await get('/api/v1/evidence/overview', clientAuth)).status >= 401);

    // Restrict the matter: finance (not on its team) no longer sees its evidence.
    const before = await get('/api/v1/evidence/overview', financeAuth);
    assert.equal(before.status, 200);
    assert.ok(before.body.certificates.some((c) => c.matterId === matterId), 'visible while unrestricted');
    await adminPool.query('UPDATE matters SET is_restricted = true WHERE id = $1', [matterId]);
    try {
      const hidden = await get('/api/v1/evidence/overview', financeAuth);
      assert.equal(hidden.status, 200);
      assert.ok(!hidden.body.certificates.some((c) => c.matterId === matterId), 'certificates hidden');
      assert.ok(!hidden.body.bundles.some((b) => b.matterId === matterId), 'bundles hidden');
      assert.ok((await get('/api/v1/evidence/overview')).body.certificates.some((c) => c.id === certId), 'creator still sees them');
    } finally {
      await adminPool.query('UPDATE matters SET is_restricted = false WHERE id = $1', [matterId]);
    }
  });

  it('keeps firms and clients out', async () => {
    assert.equal((await get(ev(), otherFirmAuth)).status, 404);
    assert.equal((await get(ev(`/bundles/${bundleId}/download`), otherFirmAuth)).status, 404);
    assert.equal((await get(ev(`/certificates/${certId}`), otherFirmAuth)).status, 404);
    assert.ok((await get(ev(), clientAuth)).status >= 401);
    const audit = await adminPool.query(
      `SELECT DISTINCT action FROM audit_events WHERE action LIKE 'S84_%' OR action LIKE 'COURT_BUNDLE_%'`,
    );
    const actions = audit.rows.map((r) => r.action);
    for (const a of [
      'S84_CERTIFICATE_DRAFTED',
      'S84_CERTIFICATE_FINALIZED',
      'S84_CERTIFICATE_SIGNED_COPY',
      'S84_CERTIFICATE_WITHDRAWN',
      'COURT_BUNDLE_STARTED',
      'COURT_BUNDLE_FINALIZED',
      'COURT_BUNDLE_DOWNLOADED',
    ]) {
      assert.ok(actions.includes(a), a);
    }
  });
});
