// Client updates: consent rules (the client's opt-out wins), manual and
// automatic updates, WhatsApp delivery through an approved template, the
// portal feed, who sees what, and isolation between firms.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { createPgPool } from '../../packages/db/dist/index.js';
import { normalizeWhatsappNumber } from '../../packages/contracts/dist/index.js';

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
const lagosDay = (n = 0) => new Date(Date.now() + 3600_000 + n * 86_400_000).toISOString().slice(0, 10);

describe('LegalOS client updates by WhatsApp', () => {
  let tmpRoot, pgCluster, app, baseUrl, adminPool, appPool, sender, termii;
  const termiiCalls = [];
  let termiiFail = false;
  let auth, clientAuth, sellerAuth, otherFirmAuth;
  let matterId, otherMatterId, clientPartyId, sellerPartyId;

  const post = (route, body, headers = auth) => apiFetch(baseUrl, route, { method: 'POST', headers, body });
  const get = (route, headers = auth) => apiFetch(baseUrl, route, { headers });
  const base = () => `/api/v1/matters/${matterId}`;
  const deliveries = async (updateId) =>
    (await adminPool.query('SELECT status, phone_e164, last_error, attempts FROM client_update_deliveries WHERE update_id = $1', [updateId])).rows;

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-updates-'));
    // A stand-in for Termii's template endpoint.
    termii = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        termiiCalls.push({ url: req.url, body: JSON.parse(raw || '{}') });
        if (termiiFail) {
          res.writeHead(500).end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message_id: `tm-${termiiCalls.length}` }));
      });
    });
    await new Promise((r) => termii.listen(0, '127.0.0.1', r));
    process.env.TERMII_API_KEY = 'test-termii-key';
    process.env.TERMII_WHATSAPP_TEMPLATE_ID = 'tpl-legal-update';
    process.env.TERMII_WHATSAPP_DEVICE_ID = 'device-123';
    process.env.TERMII_BASE_URL = `http://127.0.0.1:${termii.address().port}`;
    process.env.LEGALOS_PUBLIC_URL = 'https://app.legalos.test';
    process.env.CLIENT_UPDATE_SWEEP_INTERVAL_MS = '0';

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
    const { ClientUpdateSenderService } = await import('../../apps/api/dist/client-updates/client-updates.module.js');
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    appPool = createPgPool(process.env.DATABASE_URL);
    sender = app.get(ClientUpdateSenderService);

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
    const property = { propertyAddress: '7 Admiralty Way, Lekki', titleType: 'C of O', agreedPurchasePriceMinor: 1, seedDefaultConveyancingPack: false };
    matterId = (await post('/api/v1/matters', { title: 'Purchase of 7 Admiralty Way', referenceCode: 'AP-PR-07', propertyDetails: property })).body.matterId;
    otherMatterId = (await post('/api/v1/matters', { title: 'Another purchase', referenceCode: 'AP-PR-08', propertyDetails: property })).body.matterId;

    const addParty = async (email, fullName, partyRole, mid = matterId) => {
      const r = await post(`/api/v1/matters/${mid}/parties`, { email, fullName, partyRole, portalInitialPassword: 'ClientPortalPass!2026', phoneWhatsapp: '+2348031234567' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const l = await post('/api/v1/auth/login-portal', { email, password: 'ClientPortalPass!2026' }, {});
      return bearer(l.body.accessToken);
    };
    clientAuth = await addParty('chika@example.ng', 'Chika Obi', 'CLIENT');
    sellerAuth = await addParty('seller@example.ng', 'Vendor Estates Ltd', 'SELLER');
    const parties = await adminPool.query('SELECT id, party_role FROM matter_parties WHERE matter_id = $1', [matterId]);
    clientPartyId = parties.rows.find((p) => p.party_role === 'CLIENT').id;
    sellerPartyId = parties.rows.find((p) => p.party_role === 'SELLER').id;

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
    if (termii) termii.close();
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('normalises Nigerian numbers', () => {
    assert.equal(normalizeWhatsappNumber('0803 123 4567'), '+2348031234567');
    assert.equal(normalizeWhatsappNumber('234 803-123-4567'), '+2348031234567');
    assert.equal(normalizeWhatsappNumber('+44 7700 900123'), '+447700900123');
    assert.equal(normalizeWhatsappNumber('0123'), null);
    assert.equal(normalizeWhatsappNumber('+2340000000000'), null);
  });

  it('records consent only with a note, and nothing goes out before it', async () => {
    const first = await post(`${base()}/updates`, { body: 'Searches at the Lands Registry are under way.' });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.whatsappQueued, 0, 'no one has agreed yet');
    assert.equal(first.body.whatsappReady, true);

    const consent = (partyId, b, h = auth) => post(`${base()}/parties/${partyId}/whatsapp`, b, h);
    assert.equal((await consent(clientPartyId, { optIn: true, phone: '0803 123 4567' })).status, 400, 'how they agreed');
    assert.equal((await consent(clientPartyId, { optIn: true, phone: '12', consentNote: 'Engagement letter' })).status, 400, 'bad number');
    const ok = await consent(clientPartyId, { optIn: true, phone: '0803 123 4567', consentNote: 'Signed engagement letter, 3 Dec' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const row = (await adminPool.query('SELECT * FROM whatsapp_contacts WHERE party_id = $1', [clientPartyId])).rows[0];
    assert.equal(row.phone_e164, '+2348031234567');
    assert.equal(row.consent_source, 'STAFF_RECORDED');
    assert.equal((await consent(clientPartyId, { optIn: true }, clientAuth)).status >= 401, true, 'portal users cannot use the staff route');
    assert.equal((await consent(sellerPartyId, { optIn: true, phone: '08091234567', consentNote: 'Asked by phone' }, otherFirmAuth)).status, 404);
  });

  it('sends a manual update by WhatsApp template to the client only', async () => {
    const r = await post(`${base()}/updates`, { body: 'The deed of assignment is ready for your signature at our office.' });
    assert.equal(r.status, 201);
    assert.equal(r.body.whatsappQueued, 1);
    const sweep = await sender.runOnce();
    assert.equal(sweep.sent, 1, JSON.stringify(sweep));
    const call = termiiCalls.at(-1);
    assert.equal(call.url, '/api/send/template');
    assert.equal(call.body.phone_number, '2348031234567');
    assert.equal(call.body.template_id, 'tpl-legal-update');
    assert.equal(call.body.device_id, 'device-123');
    assert.equal(call.body.data.firm, 'Adeyemi Property Law');
    assert.equal(call.body.data.reference, 'AP-PR-07');
    assert.equal(call.body.data.link, `https://app.legalos.test/portal/matters/${matterId}`);
    assert.match(call.body.data.message, /ready for your signature/);
    assert.equal((await deliveries(r.body.id))[0].status, 'SENT');
    assert.equal((await sender.runOnce()).claimed, 0, 'sent once only');

    // The seller agreed too, but this update was for the client.
    await post(`${base()}/parties/${sellerPartyId}/whatsapp`, { optIn: true, phone: '08091234567', consentNote: 'Asked by their solicitor, 4 Dec' });
    const r2 = await post(`${base()}/updates`, { body: 'Your funds have cleared and we are arranging completion.' });
    assert.equal(r2.body.whatsappQueued, 1);
    const both = await post(`${base()}/updates`, { body: 'Completion meeting moved to Friday at 11am.', audienceRoles: ['CLIENT', 'SELLER'] });
    assert.equal(both.body.whatsappQueued, 2);
    assert.equal((await post(`${base()}/updates`, { body: 'x', audienceRoles: ['CLIENT'] })).status, 400, 'too short');
    assert.equal((await post(`${base()}/updates`, { body: 'Hello there everybody', audienceRoles: ['REGULATOR'] })).status, 400);
    await sender.runOnce();
  });

  it('the portal shows each person only the updates meant for them', async () => {
    const c = await get(`/api/v1/portal/matters/${matterId}/updates`, clientAuth);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.updates.length, 4);
    assert.equal(c.body.whatsapp.optedIn, true);
    const s = await get(`/api/v1/portal/matters/${matterId}/updates`, sellerAuth);
    assert.equal(s.body.updates.length, 1, 'only the one addressed to the seller');
    assert.match(s.body.updates[0].body, /Completion meeting/);
    assert.equal((await get(`/api/v1/portal/matters/${otherMatterId}/updates`, clientAuth)).status, 404);
    // Direct SQL as the portal user: only their own rows.
    const raw = await appPool.connect();
    try {
      await raw.query('BEGIN');
      const sellerUser = (await adminPool.query('SELECT user_id FROM matter_parties WHERE id = $1', [sellerPartyId])).rows[0].user_id;
      await raw.query("SELECT set_config('app.mode','PORTAL',true), set_config('app.user_id',$1,true)", [sellerUser]);
      const seen = await raw.query('SELECT count(*)::int AS n FROM client_updates');
      assert.equal(seen.rows[0].n, 1);
      const contacts = await raw.query('SELECT count(*)::int AS n FROM whatsapp_contacts');
      assert.equal(contacts.rows[0].n, 1, 'their own contact only');
      assert.equal((await raw.query('SELECT count(*)::int AS n FROM client_update_deliveries')).rows[0].n, 0);
      await assert.rejects(raw.query(`UPDATE whatsapp_contacts SET opted_in = true WHERE party_id = $1`, [clientPartyId]).then((r) => {
        if (r.rowCount === 0) throw new Error('no rows');
      }));
      await raw.query('ROLLBACK');
    } finally {
      raw.release();
    }
  });

  it('a client who opts out in the portal stops messages, and only they can opt back in', async () => {
    const q = await post(`${base()}/updates`, { body: 'Queued before they switched off.' });
    assert.equal(q.body.whatsappQueued, 1);
    const off = await post(`/api/v1/portal/matters/${matterId}/whatsapp`, { optIn: false }, clientAuth);
    assert.equal(off.status, 200, JSON.stringify(off.body));
    await sender.runOnce();
    assert.equal((await deliveries(q.body.id))[0].status, 'CANCELLED', 'not sent after opting out');
    const again = await post(`${base()}/parties/${clientPartyId}/whatsapp`, { optIn: true, consentNote: 'They said yes on the phone' });
    assert.equal(again.status, 409);
    await assert.rejects(
      adminPool.query(`UPDATE whatsapp_contacts SET opted_in = true WHERE party_id = $1`, [clientPartyId]),
      /WHATSAPP_CLIENT_OPTED_OUT/,
    );
    assert.equal((await post(`${base()}/updates`, { body: 'Nobody on WhatsApp gets this one.' })).body.whatsappQueued, 0);
    assert.equal((await post(`/api/v1/portal/matters/${matterId}/whatsapp`, { optIn: true }, clientAuth)).status, 400, 'number needed');
    const on = await post(`/api/v1/portal/matters/${matterId}/whatsapp`, { optIn: true, phone: '0805 555 1212' }, clientAuth);
    assert.equal(on.status, 200);
    const row = (await adminPool.query('SELECT * FROM whatsapp_contacts WHERE party_id = $1', [clientPartyId])).rows[0];
    assert.equal(row.phone_e164, '+2348055551212');
    assert.equal(row.consent_source, 'PORTAL');
    assert.equal(row.client_opted_out_at, null);
  });

  it('automatic updates follow court dates and completion steps only when switched on', async () => {
    const count = async () => (await adminPool.query(`SELECT count(*)::int AS n FROM client_updates WHERE matter_id = $1 AND kind <> 'MANUAL'`, [matterId])).rows[0].n;
    const step = (code, doneOn) => post(`${base()}/completion/steps/${code}`, { status: 'DONE', doneOn });
    assert.equal((await step('OFFER_ACCEPTED', lagosDay(-20))).status, 200);
    assert.equal(await count(), 0, 'off by default');

    assert.equal((await post(`${base()}/updates/settings`, { autoUpdates: true })).status, 200);
    assert.equal((await step('SEARCHES_DONE', lagosDay(-10))).status, 200);
    const c = await post(`${base()}/court/cases`, {
      court: 'LAGOS_HC',
      courtName: 'High Court of Lagos State, Ikeja Division',
      suitNumber: 'ID/77/2026',
      ourSide: 'CLAIMANT',
      otherSide: 'Lekki Estates Ltd',
      shareWithClient: true,
      firstHearing: { date: lagosDay(14), time: '09:00', purpose: 'MENTION', shareWithClient: true },
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const kinds = (await adminPool.query(`SELECT kind, body, audience_roles FROM client_updates WHERE matter_id = $1 AND kind <> 'MANUAL' ORDER BY created_at`, [matterId])).rows;
    assert.deepEqual(kinds.map((k) => k.kind), ['COMPLETION_STEP', 'COURT_DATE_SET'], JSON.stringify(kinds));
    assert.deepEqual(kinds[0].audience_roles, ['CLIENT', 'BUYER']);
    assert.match(kinds[1].body, /ID\/77\/2026/);
    const sweep = await sender.runOnce();
    assert.equal(sweep.sent, 2, JSON.stringify(sweep));

    // A court date kept from the client sends nothing.
    const c2 = await post(`${base()}/court/cases`, {
      court: 'LAGOS_HC',
      courtName: 'High Court of Lagos State, Ikeja Division',
      suitNumber: 'ID/78/2026',
      ourSide: 'CLAIMANT',
      otherSide: 'Someone Else',
    });
    assert.equal(c2.status, 201, JSON.stringify(c2.body));
    const before = await count();
    const h2 = await post(`${base()}/court/cases/${c2.body.caseId}/hearings`, { date: lagosDay(20), purpose: 'MENTION', shareWithClient: false });
    assert.equal(h2.status, 201, JSON.stringify(h2.body));
    assert.equal(await count(), before);
  });

  it('retries failures, records them, and says when WhatsApp is not set up', async () => {
    termiiFail = true;
    const r = await post(`${base()}/updates`, { body: 'This one will fail the first time.' });
    const s1 = await sender.runOnce();
    assert.equal(s1.retrying, 1, JSON.stringify(s1));
    const d = (await deliveries(r.body.id))[0];
    assert.equal(d.status, 'PENDING');
    assert.match(d.last_error, /TERMII_HTTP_500/);
    termiiFail = false;
    const s2 = await sender.runOnce(new Date(Date.now() + 2 * 60_000));
    assert.equal(s2.sent, 1, JSON.stringify(s2));

    const v = await get(`${base()}/updates`);
    assert.equal(v.status, 200);
    assert.equal(v.body.settings.whatsappReady, true);
    assert.equal(v.body.settings.autoUpdates, true);
    const chika = v.body.contacts.find((x) => x.fullName === 'Chika Obi');
    assert.equal(chika.optedIn, true);
    assert.equal(chika.consentSource, 'PORTAL');
    const failedOnce = v.body.updates.find((u) => u.id === r.body.id);
    assert.equal(failedOnce.deliveries[0].status, 'SENT');
    assert.equal(v.body.updates.find((u) => u.kind === 'COURT_DATE_SET').author, null, 'automatic updates have no author');
  });

  it('limits manual updates per day, keeps a trail, and nothing is edited or deleted', async () => {
    const used = (await adminPool.query(`SELECT count(*)::int AS n FROM client_updates WHERE matter_id = $1 AND kind = 'MANUAL'`, [matterId])).rows[0].n;
    for (let i = used; i < 20; i += 1) {
      assert.equal((await post(`${base()}/updates`, { body: `Routine update number ${i}` })).status, 201);
    }
    assert.equal((await post(`${base()}/updates`, { body: 'One too many for today.' })).status, 409);
    await assert.rejects(appPool.query('DELETE FROM client_updates'), /permission denied/);
    await assert.rejects(appPool.query(`UPDATE client_updates SET body = 'rewritten'`), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM client_update_deliveries'), /permission denied/);
    await assert.rejects(appPool.query('DELETE FROM whatsapp_contacts'), /permission denied/);
    const audit = await adminPool.query(`SELECT action, count(*)::int AS n FROM audit_events WHERE action LIKE 'WHATSAPP_%' OR action LIKE 'CLIENT_UPDATE%' GROUP BY action`);
    const by = Object.fromEntries(audit.rows.map((a) => [a.action, a.n]));
    assert.ok(by.CLIENT_UPDATE_SENT >= 20 && by.WHATSAPP_CONSENT_RECORDED >= 3 && by.WHATSAPP_CONSENT_WITHDRAWN >= 1 && by.CLIENT_UPDATE_SETTINGS_CHANGED === 1, JSON.stringify(by));
    const x = await get(`${base()}/updates`, otherFirmAuth);
    assert.equal(x.status, 404);
  });
});
