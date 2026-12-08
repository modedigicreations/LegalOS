// Electronic signatures: a PDF from the Matter Vault sent to staff and portal
// clients, signed in order, completed by LegalOS into a new vault version with
// a signing certificate, and an s.84 certificate signed into its signed copy.
// Only the signer can sign; closed requests never change; firms and other
// clients are kept out.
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
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function samplePdf(pages, label) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]).drawText(`${label} page ${i + 1}`, { x: 60, y: 760, size: 14, font });
  return Buffer.from(await doc.save());
}
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('LegalOS electronic signatures', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool;
  let auth, partnerId, lawyerAuth, lawyerId, lawyerSecret, clientAuth, otherClientAuth, otherFirmAuth;
  let matterId, chidiPartyId, amakaPartyId, contractV1, contractSha, internalPdf, docxV;
  let mainReq;

  const req = (method) => (route, body, headers = auth) => apiFetch(baseUrl, route, { method, headers, body });
  const post = req('POST');
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const sig = (suffix = '') => `/api/v1/matters/${matterId}/signatures${suffix}`;
  const resetSteps = () => adminPool.query('UPDATE users SET last_login_totp_step = NULL, last_stepup_totp_step = NULL');

  async function upload(title, fileName, mimeType, bytes, extra = {}) {
    const r = await post(`/api/v1/matters/${matterId}/documents`, {
      title,
      fileName,
      mimeType,
      category: 'COMMERCIAL_CONTRACT',
      contentBase64: bytes.toString('base64'),
      ...extra,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.versionId;
  }

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-signatures-'));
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
        enabledModules: ['LITIGATION', 'CONTRACTS'],
        requireMfaStepUp: false,
        adminFullName: 'Ngozi Okafor',
        adminEmail: 'ngozi@okaforbello.ng',
        adminPassword: 'ManagingPartnerPass!2026',
      },
      {},
    );
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    auth = bearer(reg.body.accessToken);
    partnerId = reg.body.user.id;

    const inv = await post('/api/v1/auth/staff/invite', {
      email: 'tunde@okaforbello.ng',
      fullName: 'Tunde Bakare',
      password: 'InvitedLawyerPass!2026',
      staffRole: 'LAWYER',
    });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    lawyerId = inv.body.userId;
    lawyerSecret = inv.body.totpSecretBase32;
    const ll = await post(
      '/api/v1/auth/login-workspace',
      { email: 'tunde@okaforbello.ng', password: 'InvitedLawyerPass!2026', totpCode: generateTotpCode(lawyerSecret) },
      {},
    );
    lawyerAuth = bearer(ll.body.accessToken);

    const m = await post('/api/v1/matters', { title: 'Supply agreement', referenceCode: 'OB-SIGN-1', module: 'LITIGATION' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    matterId = m.body.matterId;

    const p1 = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'chidi@okorofarms.ng',
      fullName: 'Chidi Okoro',
      partyRole: 'CLIENT',
      portalInitialPassword: 'ClientPortalPass!2026',
    });
    assert.equal(p1.status, 201, JSON.stringify(p1.body));
    chidiPartyId = p1.body.partyId ?? p1.body.id;
    const p2 = await post(`/api/v1/matters/${matterId}/parties`, {
      email: 'amaka@lekki.ng',
      fullName: 'Amaka Eze',
      partyRole: 'COUNTERPARTY',
      portalInitialPassword: 'OtherPortalPass!2026',
    });
    assert.equal(p2.status, 201, JSON.stringify(p2.body));
    amakaPartyId = p2.body.partyId ?? p2.body.id;
    clientAuth = bearer((await post('/api/v1/auth/login-portal', { email: 'chidi@okorofarms.ng', password: 'ClientPortalPass!2026' }, {})).body.accessToken);
    otherClientAuth = bearer((await post('/api/v1/auth/login-portal', { email: 'amaka@lekki.ng', password: 'OtherPortalPass!2026' }, {})).body.accessToken);

    const contract = await samplePdf(2, 'Supply agreement');
    contractSha = sha(contract);
    contractV1 = await upload('Supply agreement', 'supply-agreement.pdf', 'application/pdf', contract, {
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT'],
    });
    internalPdf = await upload('Internal memo', 'memo.pdf', 'application/pdf', await samplePdf(1, 'Memo'));
    docxV = await upload('Draft', 'draft.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', Buffer.from('PK\x03\x04 fake'));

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

  it('lists signable PDFs and the people who can sign; refuses non-PDFs, unshared documents and outsiders', async () => {
    const opts = await get(sig());
    assert.equal(opts.status, 200, JSON.stringify(opts.body));
    const pdfIds = opts.body.documents.map((d) => d.versionId);
    assert.ok(pdfIds.includes(contractV1) && pdfIds.includes(internalPdf) && !pdfIds.includes(docxV), 'only PDFs');
    assert.ok(opts.body.staff.some((s) => s.userId === lawyerId));
    assert.ok(opts.body.clients.some((c) => c.partyId === chidiPartyId));

    const bad = (body) => post(sig(), body);
    assert.equal((await bad({ documentVersionId: docxV, signers: [{ kind: 'STAFF', userId: lawyerId }] })).status, 400, 'Word refused');
    const unshared = await bad({ documentVersionId: internalPdf, signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] });
    assert.equal(unshared.status, 400);
    assert.match(JSON.stringify(unshared.body), /Share the document/);
    assert.equal(
      (await bad({ documentVersionId: contractV1, signers: [{ kind: 'CLIENT', partyId: amakaPartyId }] })).status,
      400,
      'not shared with the counterparty role',
    );
    const otherPartner = await get('/api/v1/auth/me', otherFirmAuth);
    const outsiderId = otherPartner.body?.user?.id ?? otherPartner.body?.id ?? '00000000-0000-4000-8000-000000000000';
    assert.equal((await bad({ documentVersionId: contractV1, signers: [{ kind: 'STAFF', userId: outsiderId }] })).status, 400, 'other firm staff');
    assert.equal(
      (await bad({ documentVersionId: contractV1, signers: [{ kind: 'STAFF', userId: lawyerId }, { kind: 'STAFF', userId: lawyerId }] })).status,
      400,
      'no duplicates',
    );
    assert.equal((await post(sig(), { documentVersionId: contractV1, signers: [{ kind: 'STAFF', userId: lawyerId }] }, clientAuth)).status >= 401, true);
  });

  it('sends a PDF to a lawyer then the client, in order; one open request per document', async () => {
    const r = await post(sig(), {
      documentVersionId: contractV1,
      message: 'Please sign the supply agreement.',
      sequential: true,
      signers: [
        { kind: 'STAFF', userId: lawyerId },
        { kind: 'CLIENT', partyId: chidiPartyId },
      ],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    mainReq = r.body.id;
    const again = await post(sig(), { documentVersionId: contractV1, signers: [{ kind: 'STAFF', userId: lawyerId }] });
    assert.equal(again.status, 409, 'one open request per document');

    const portal = await get('/api/v1/portal/signatures', clientAuth);
    assert.equal(portal.status, 200, JSON.stringify(portal.body));
    const mine = portal.body.requests.find((x) => x.id === mainReq);
    assert.ok(mine, 'client sees the request');
    assert.equal(mine.myTurn, false, 'waits for the lawyer first');
    assert.equal(mine.sourceSha256, contractSha);
    const early = await post(
      `/api/v1/portal/signatures/${mainReq}/sign`,
      { typedName: 'Chidi Okoro', consent: true, documentSha256: contractSha },
      clientAuth,
    );
    assert.equal(early.status, 409, 'not their turn yet');
    const doc = await get(`/api/v1/portal/signatures/${mainReq}/document`, clientAuth);
    assert.equal(doc.status, 200);
    assert.equal(sha(Buffer.from(doc.body.contentBase64, 'base64')), contractSha, 'exact bytes being signed');
  });

  it('staff sign with their authenticator; only the named signer can sign', async () => {
    const url = sig(`/${mainReq}/sign`);
    const base = { typedName: 'Tunde Bakare', consent: true, documentSha256: contractSha };
    assert.equal((await post(url, base, auth)).status, 403, 'the partner is not a signer');
    assert.equal((await post(url, base, lawyerAuth)).status, 400, 'needs the authenticator code');
    assert.equal((await post(url, { ...base, consent: false, totpCode: '123456' }, lawyerAuth)).status, 400, 'needs consent');
    assert.equal((await post(url, { ...base, documentSha256: 'a'.repeat(64), totpCode: '123456' }, lawyerAuth)).status, 409, 'wrong document');
    assert.ok((await post(url, { ...base, totpCode: '000000' }, lawyerAuth)).status >= 401, 'wrong code');
    await resetSteps();
    const ok = await post(url, { ...base, totpCode: generateTotpCode(lawyerSecret) }, lawyerAuth);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.completed, false);
    await resetSteps();
    assert.equal((await post(url, { ...base, totpCode: generateTotpCode(lawyerSecret) }, lawyerAuth)).status, 409, 'once only');
  });

  it('the database refuses forged signatures and forged completion', async () => {
    const client = await appPool.connect();
    try {
      const tenant = (await adminPool.query('SELECT tenant_id FROM matters WHERE id = $1', [matterId])).rows[0].tenant_id;
      const asStaff = async (sql, params) => {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.mode','WORKSPACE',true), set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true)", [
          tenant,
          partnerId,
        ]);
        try {
          await client.query(sql, params);
          await client.query('COMMIT');
          return null;
        } catch (e) {
          await client.query('ROLLBACK');
          return e.message;
        }
      };
      const forged = await asStaff(
        `UPDATE signature_signers SET status = 'SIGNED', typed_name = 'x', signed_sha256 = $2, auth_method = 'PORTAL_SIGN_IN',
                consent_text = 'x', acted_at = now() WHERE request_id = $1 AND signer_kind = 'CLIENT'`,
        [mainReq, contractSha],
      );
      assert.match(forged ?? '', /only the signer/);
      const complete = await asStaff(
        `UPDATE signature_requests SET status = 'COMPLETED', signed_version_id = source_version_id, signed_sha256 = source_sha256, completed_at = now() WHERE id = $1`,
        [mainReq],
      );
      assert.match(complete ?? '', /only LegalOS/);
      const del = await asStaff('DELETE FROM signature_signers WHERE request_id = $1', [mainReq]);
      assert.match(del ?? '', /cannot be removed/);
    } finally {
      client.release();
    }
  });

  it('the client signs last; LegalOS stores the signed PDF as the next version with a signing certificate', async () => {
    const other = await post(
      `/api/v1/portal/signatures/${mainReq}/sign`,
      { typedName: 'Amaka Eze', consent: true, documentSha256: contractSha },
      otherClientAuth,
    );
    assert.ok([403, 404].includes(other.status), `another client cannot sign (${other.status})`);
    const r = await post(
      `/api/v1/portal/signatures/${mainReq}/sign`,
      { typedName: 'Chidi Okoro', consent: true, documentSha256: contractSha, signaturePng: PNG_B64 },
      clientAuth,
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.completed, true, JSON.stringify(r.body));
    assert.equal(r.body.status, 'COMPLETED');

    const v = (
      await adminPool.query(
        'SELECT v.version_no, v.parent_version_id, v.sha256_hex, d.current_version_no FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = $1',
        [r.body.signedVersionId],
      )
    ).rows[0];
    assert.equal(v.version_no, 2);
    assert.equal(v.current_version_no, 2);
    assert.equal(v.parent_version_id, contractV1);

    const dl = await get(`/api/v1/portal/signatures/${mainReq}/document`, clientAuth);
    assert.equal(dl.status, 200);
    assert.equal(dl.body.signed, true);
    const signedBytes = Buffer.from(dl.body.contentBase64, 'base64');
    assert.equal(sha(signedBytes), v.sha256_hex);
    const pdf = await PDFDocument.load(signedBytes);
    assert.equal(pdf.getPageCount(), 3, 'two original pages plus the signing certificate');
    assert.match(pdf.getTitle() ?? '', /\(signed\)/);

    const signers = (await adminPool.query('SELECT status, auth_method, signed_sha256, signature_png IS NOT NULL AS drew FROM signature_signers WHERE request_id = $1 ORDER BY position', [mainReq])).rows;
    assert.deepEqual(
      signers.map((s) => [s.status, s.auth_method, s.signed_sha256, s.drew]),
      [
        ['SIGNED', 'STAFF_AUTHENTICATOR', contractSha, false],
        ['SIGNED', 'PORTAL_SIGN_IN', contractSha, true],
      ],
    );
  });

  it('a finished request never changes', async () => {
    const again = await post(
      `/api/v1/portal/signatures/${mainReq}/sign`,
      { typedName: 'Chidi Okoro', consent: true, documentSha256: contractSha },
      clientAuth,
    );
    assert.equal(again.status, 409);
    assert.equal((await post(sig(`/${mainReq}/cancel`), { reason: 'changed my mind' })).status, 409);
    await assert.rejects(
      adminPool.query(`UPDATE signature_requests SET title = 'Tampered' WHERE id = $1`, [mainReq]),
      /cannot change/,
      'even the database owner hits the guard',
    );
  });

  it('declining or cancelling closes the request', async () => {
    const d = await post(sig(), { documentVersionId: internalPdf, signers: [{ kind: 'STAFF', userId: lawyerId }] });
    assert.equal(d.status, 201, JSON.stringify(d.body));
    assert.equal((await post(sig(`/${d.body.id}/decline`), { reason: 'Wrong draft' }, auth)).status, 403, 'only a signer declines');
    const dec = await post(sig(`/${d.body.id}/decline`), { reason: 'Wrong draft' }, lawyerAuth);
    assert.equal(dec.status, 200, JSON.stringify(dec.body));
    await resetSteps();
    const late = await post(
      sig(`/${d.body.id}/sign`),
      { typedName: 'Tunde', consent: true, documentSha256: (await adminPool.query('SELECT sha256_hex FROM document_versions WHERE id = $1', [internalPdf])).rows[0].sha256_hex, totpCode: generateTotpCode(lawyerSecret) },
      lawyerAuth,
    );
    assert.equal(late.status, 409);

    // Signed contract is now v2; send it again to the client, then cancel.
    const list = await get(sig());
    const v2 = list.body.documents.find((x) => x.title === 'Supply agreement');
    const c = await post(sig(), { documentVersionId: v2.versionId, signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal((await post(sig(`/${c.body.id}/cancel`), { reason: 'Sent in error' }, clientAuth)).status >= 401, true);
    const can = await post(sig(`/${c.body.id}/cancel`), { reason: 'Sent in error' });
    assert.equal(can.status, 200, JSON.stringify(can.body));
    const cl = await get('/api/v1/portal/signatures', clientAuth);
    assert.equal(cl.body.requests.find((x) => x.id === c.body.id).status, 'CANCELLED');
    const s = await post(`/api/v1/portal/signatures/${c.body.id}/sign`, { typedName: 'Chidi Okoro', consent: true, documentSha256: '0'.repeat(64) }, clientAuth);
    assert.equal(s.status, 409);
  });

  it('signs a final s.84 certificate and keeps it as the signed copy', async () => {
    const ev = (s = '') => `/api/v1/matters/${matterId}/evidence${s}`;
    const created = await post(ev('/certificates'), {
      documentVersionIds: [internalPdf],
      signatoryName: 'Chidi Okoro',
      signatoryPosition: 'Managing Director, Okoro Farms Ltd',
      activities: 'the business of Okoro Farms Ltd',
      periodFrom: '2025-01-01',
      periodTo: '2026-06-30',
      devices: 'Dell Latitude laptop',
      manner: 'Typed in Microsoft Word and saved as a PDF.',
      operatedProperly: true,
      place: 'Lagos',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const certId = created.body.id;
    const sr = (body) => post(`/api/v1/matters/${matterId}/evidence/certificates/${certId}/signature-request`, body);
    assert.equal((await sr({ signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] })).status, 400, 'draft cannot be sent');
    assert.equal((await post(ev(`/certificates/${certId}/finalize`), {})).status, 200);
    const r = await sr({ signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await sr({ signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] })).status, 409, 'already waiting');

    const mine = (await get('/api/v1/portal/signatures', clientAuth)).body.requests.find((x) => x.id === r.body.id);
    assert.ok(mine && mine.myTurn && mine.certificateId === certId);
    const doc = await get(`/api/v1/portal/signatures/${r.body.id}/document`, clientAuth);
    assert.equal(doc.status, 200, 'shared with the client so they can read it');
    const signed = await post(
      `/api/v1/portal/signatures/${r.body.id}/sign`,
      { typedName: 'Chidi Okoro', consent: true, documentSha256: sha(Buffer.from(doc.body.contentBase64, 'base64')), signaturePng: PNG_B64 },
      clientAuth,
    );
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.equal(signed.body.completed, true);
    const view = await get(ev(`/certificates/${certId}`));
    assert.equal(view.body.signedCopyVersionId, signed.body.signedVersionId, 'signed copy attached');
    assert.equal((await sr({ signers: [{ kind: 'CLIENT', partyId: chidiPartyId }] })).status, 409, 'already signed');
  });

  it('keeps other firms and other clients out, and records everything in the audit ledger', async () => {
    assert.equal((await get(sig(), otherFirmAuth)).status, 404);
    assert.equal((await get(sig(`/${mainReq}/download`), otherFirmAuth)).status, 404);
    assert.deepEqual((await get('/api/v1/signatures/overview', otherFirmAuth)).body.requests, []);
    assert.ok((await get(sig(), clientAuth)).status >= 401);
    const amaka = await get('/api/v1/portal/signatures', otherClientAuth);
    assert.equal(amaka.status, 200);
    assert.deepEqual(amaka.body.requests, [], 'not a signer on anything');
    assert.equal((await get(`/api/v1/portal/signatures/${mainReq}`, otherClientAuth)).status, 404);
    assert.equal((await get(`/api/v1/portal/signatures/${mainReq}/document`, otherClientAuth)).status, 404);
    assert.ok((await get('/api/v1/portal/signatures', auth)).status >= 401, 'staff token is not a portal session');

    const overview = await get('/api/v1/signatures/overview');
    assert.equal(overview.status, 200);
    assert.ok(overview.body.requests.some((x) => x.id === mainReq && x.status === 'COMPLETED' && x.matterReference === 'OB-SIGN-1'));

    const actions = (await adminPool.query(`SELECT DISTINCT action FROM audit_events WHERE action LIKE 'SIGNATURE_%'`)).rows.map((r) => r.action);
    for (const a of ['SIGNATURE_REQUESTED', 'SIGNATURE_SIGNED', 'SIGNATURE_COMPLETED', 'SIGNATURE_DECLINED', 'SIGNATURE_CANCELLED', 'SIGNATURE_DOCUMENT_VIEWED']) {
      assert.ok(actions.includes(a), a);
    }
  });
});
