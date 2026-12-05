import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { startTestCluster } from './pg-harness.mjs';
import { generateTotpCode } from '../../packages/crypto/dist/index.js';
import { createPgPool, withWorkspaceContext } from '../../packages/db/dist/index.js';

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

// Step-up codes are single-use per 30s time step (replay protection), so
// consecutive step-ups need distinct steps: use the next step (the server
// accepts +/-1) or wait for the clock to move on.
const lastStepUpStep = new Map();
async function freshStepUpTotp(secretBase32) {
  for (;;) {
    const nowStep = Math.floor(Date.now() / 30_000);
    const last = lastStepUpStep.get(secretBase32) ?? -Infinity;
    const candidate = Math.max(nowStep, last + 1);
    if (candidate <= nowStep + 1) {
      lastStepUpStep.set(secretBase32, candidate);
      return generateTotpCode(secretBase32, candidate * 30_000 + 1);
    }
    await new Promise((r) => setTimeout(r, (nowStep + 1) * 30_000 - Date.now() + 50));
  }
}

async function apiFetch(baseUrl, route, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: json };
}

describe('LegalOS Adversarial Security, RLS, WORM & Multi-Party Suite', () => {
  let tmpRoot;
  let pgCluster;
  let pgPort;
  let app;
  let baseUrl;
  let adminPool;
  let appPool;

  // Shared state across sequential end-to-end scenario tests
  let firmA;
  let firmB;
  let partnerTunde;
  let paralegalKemi;
  let matterIkoyi;
  let matterFirmBCompliance;
  let titleSearchDoc;
  let deedDraftDoc;

  before(async () => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'legalos-sec-'));

    pgPort = await getFreePort();

    pgCluster = startTestCluster({ tmpRoot, port: pgPort });

    const bootstrapPool = createPgPool(
      `postgresql://postgres@127.0.0.1:${pgPort}/postgres`,
    );
    await bootstrapPool.query('CREATE DATABASE legalos');
    await bootstrapPool.end();

    process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/legalos`;
    process.env.DATABASE_URL = `postgresql://legalos_app:legalos_dev_password@127.0.0.1:${pgPort}/legalos`;
    process.env.VAULT_LOCAL_ROOT = path.join(tmpRoot, 'worm-vault');
    process.env.VAULT_INTAKE_QUARANTINE_ROOT = path.join(
      tmpRoot,
      'intake-quarantine',
    );
    process.env.JWT_ACCESS_SECRET =
      'test-access-secret-64-chars-minimum-high-entropy-legalos-2026-ok';
    process.env.JWT_STEPUP_SECRET =
      'test-stepup-secret-64-chars-minimum-high-entropy-legalos-2026-ok';
    process.env.LEGALOS_MASTER_KEK_HEX =
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    process.env.AUDIT_HMAC_SECRET =
      'test-audit-hmac-secret-64-chars-minimum-tamper-evident-ledger-ok';

    const { createLegalOsApp } = await import(
      '../../apps/api/dist/main.js'
    );
    app = await createLegalOsApp();
    await app.listen(0, '127.0.0.1');
    const httpServer = app.getHttpServer();
    const addr = httpServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    appPool = createPgPool(process.env.DATABASE_URL);
  });

  after(async () => {
    if (appPool) await appPool.end().catch(() => {});
    if (adminPool) await adminPool.end().catch(() => {});
    if (app) await app.close().catch(() => {});
    if (pgCluster) pgCluster.stop();
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('1. onboards isolated tenants & revokes entire refresh token family upon replay', async () => {
    const resA = await apiFetch(baseUrl, '/api/v1/auth/register-tenant', {
      method: 'POST',
      body: {
        tenantName: 'Aluko & Partners LP',
        tenantType: 'LAW_FIRM',
        jurisdiction: 'NG',
        defaultCurrency: 'NGN',
        enabledModules: ['PROPERTY'],
        requireMfaStepUp: true,
        adminFullName: 'Funke Aluko SAN',
        adminEmail: 'funke@alukolaw.ng',
        adminPassword: 'StrongManagingPartner!2026',
      },
    });
    assert.equal(resA.status, 201);
    firmA = resA.body;

    const resB = await apiFetch(baseUrl, '/api/v1/auth/register-tenant', {
      method: 'POST',
      body: {
        tenantName: 'Vanguard Corporate Secretaries',
        tenantType: 'LAW_FIRM',
        jurisdiction: 'NG',
        defaultCurrency: 'NGN',
        enabledModules: ['COMPLIANCE', 'CONTRACTS'],
        requireMfaStepUp: true,
        adminFullName: 'Bello Musa',
        adminEmail: 'bello@vanguardsec.ng',
        adminPassword: 'StrongCorporateSec!2026',
      },
    });
    assert.equal(resB.status, 201);
    firmB = resB.body;

    // Rotate Firm A refresh token once -> succeeds
    const rot1 = await apiFetch(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: firmA.refreshToken },
    });
    assert.equal(rot1.status, 201);
    assert.ok(rot1.body.refreshToken);

    // Replay the already-used refresh token -> MUST trigger family revocation!
    const replay = await apiFetch(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: firmA.refreshToken },
    });
    assert.equal(replay.status, 401);
    assert.match(String(replay.body.message), /REFRESH_TOKEN_REUSE_DETECTED/);

    // Verify that even the newly rotated token from that compromised family is now dead!
    const afterCompromise = await apiFetch(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: rot1.body.refreshToken },
    });
    assert.equal(afterCompromise.status, 401);
  });

  it('2. enforces PostgreSQL Row-Level Security (RLS) across tenants at both API and SQL layers', async () => {
    const createRes = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        title: 'Plot 14 Banana Island Waterfront Acquisition',
        referenceCode: 'LOS-NG-2026-014',
        module: 'PROPERTY',
        jurisdiction: 'NG',
        currency: 'NGN',
        propertyDetails: {
          propertyAddress: 'Plot 14 Zone B, Banana Island, Ikoyi, Lagos',
          titleType: 'Certificate of Occupancy (Lagos State)',
          titleReferenceNumber: 'C-OF-O/LA/VOL42/P19',
          surveyPlanNumber: 'SURV/LA/2026/88412',
          localGovernmentArea: 'Eti-Osa',
          stateOrRegion: 'Lagos',
          agreedPurchasePriceMinor: 45_000_000_000,
          seedDefaultConveyancingPack: true,
        },
      },
    });
    assert.equal(createRes.status, 201);
    matterIkoyi = createRes.body;
    assert.equal(matterIkoyi.seededMilestones.length, 4);

    // Firm B attempts to create a PROPERTY matter without PROPERTY module entitlement -> 403
    const unentitled = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmB.accessToken}` },
      body: {
        title: 'Unauthorized Property Deal',
        referenceCode: 'VCS-PROP-001',
        module: 'PROPERTY',
      },
    });
    assert.equal(unentitled.status, 403);

    // Firm B creates a legitimate COMPLIANCE matter
    const compRes = await apiFetch(baseUrl, '/api/v1/matters', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmB.accessToken}` },
      body: {
        title: 'Nwosu Holdings Ltd — 2026 CAC Annual Returns',
        referenceCode: 'VCS-CAC-2026-089',
        module: 'COMPLIANCE',
        jurisdiction: 'NG',
        currency: 'NGN',
      },
    });
    assert.equal(compRes.status, 201);
    matterFirmBCompliance = compRes.body;

    // Firm B cannot read Firm A's Matter via API
    const crossRead = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${firmB.accessToken}` },
      },
    );
    assert.equal(crossRead.status, 404);

    // Direct SQL query without WHERE clause under Firm B RLS context MUST return ONLY Firm B's Matter!
    const rawRowsForFirmB = await withWorkspaceContext(
      appPool,
      { tenantId: firmB.tenant.id, userId: firmB.user.id },
      async (client) => {
        const res = await client.query('SELECT id, tenant_id FROM matters');
        return res.rows;
      },
    );
    assert.equal(rawRowsForFirmB.length, 1);
    assert.equal(rawRowsForFirmB[0].id, matterFirmBCompliance.matterId);
  });

  it('3. enforces TOTP Step-Up MFA & Conflict-of-Interest Ethical Walls even against Partners', async () => {
    // Invite staff requires tenant:manage_security (which requires Step-Up MFA!)
    const noStepUpInvite = await apiFetch(baseUrl, '/api/v1/auth/staff/invite', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        email: 'tunde@alukolaw.ng',
        fullName: 'Tunde Bakare',
        password: 'PartnerPassword!2026',
        staffRole: 'PARTNER',
      },
    });
    assert.equal(noStepUpInvite.status, 403);
    assert.match(String(noStepUpInvite.body.message), /STEP_UP_MFA_REQUIRED/);

    // Obtain valid TOTP Step-Up token for tenant:manage_security
    const stepUpSec = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'tenant:manage_security',
      },
    });
    assert.equal(stepUpSec.status, 201);

    const invitePartner = await apiFetch(baseUrl, '/api/v1/auth/staff/invite', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firmA.accessToken}`,
        'X-Step-Up-Token': stepUpSec.body.stepUpToken,
      },
      body: {
        email: 'tunde@alukolaw.ng',
        fullName: 'Tunde Bakare',
        password: 'PartnerPassword!2026',
        staffRole: 'PARTNER',
      },
    });
    assert.equal(invitePartner.status, 201);
    partnerTunde = invitePartner.body;

    // Replaying the consumed single-use step-up token MUST fail with 403 STEP_UP_TOKEN_ALREADY_USED!
    const replayStepUp = await apiFetch(
      baseUrl,
      '/api/v1/auth/staff/invite',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpSec.body.stepUpToken,
        },
        body: {
          email: 'kemi@alukolaw.ng',
          fullName: 'Kemi Adeyemi',
          password: 'ParalegalPassword!2026',
          staffRole: 'PARALEGAL',
        },
      },
    );
    assert.equal(replayStepUp.status, 403);
    assert.match(
      String(replayStepUp.body.message),
      /STEP_UP_TOKEN_ALREADY_USED/,
    );

    const stepUpSec2 = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'tenant:manage_security',
      },
    });
    assert.equal(stepUpSec2.status, 201);

    const inviteParalegal = await apiFetch(
      baseUrl,
      '/api/v1/auth/staff/invite',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpSec2.body.stepUpToken,
        },
        body: {
          email: 'kemi@alukolaw.ng',
          fullName: 'Kemi Adeyemi',
          password: 'ParalegalPassword!2026',
          staffRole: 'PARALEGAL',
        },
      },
    );
    assert.equal(inviteParalegal.status, 201);
    paralegalKemi = inviteParalegal.body;

    // Login as Partner Tunde
    const tundeLogin = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
      method: 'POST',
      body: {
        email: 'tunde@alukolaw.ng',
        password: 'PartnerPassword!2026',
        totpCode: generateTotpCode(partnerTunde.totpSecretBase32),
      },
    });
    assert.equal(tundeLogin.status, 201);
    partnerTunde.accessToken = tundeLogin.body.accessToken;

    // Before Ethical Wall: Tunde CAN view the Matter
    const beforeWall = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${partnerTunde.accessToken}` },
      },
    );
    assert.equal(beforeWall.status, 200);

    // Managing Partner obtains Step-Up token for ethical_wall:manage and walls off Tunde
    const stepUpWall = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'ethical_wall:manage',
      },
    });
    assert.equal(stepUpWall.status, 201);

    const wallRes = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/ethical-walls`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpWall.body.stepUpToken,
        },
        body: {
          excludedUserId: partnerTunde.userId,
          reason: 'Conflict of interest: prior counsel to vendor JV.',
        },
      },
    );
    assert.equal(wallRes.status, 201);

    // After Ethical Wall: Partner Tunde is immediately blocked by PostgreSQL RLS!
    const afterWall = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${partnerTunde.accessToken}` },
      },
    );
    assert.equal(afterWall.status, 404);

    const tundeMatterList = await apiFetch(baseUrl, '/api/v1/matters', {
      headers: { Authorization: `Bearer ${partnerTunde.accessToken}` },
    });
    assert.equal(tundeMatterList.body.matters.length, 0);
  });

  it('4. enforces WORM immutability, malware rejection & mandatory human-in-the-loop AI quarantine', async () => {
    // Reject dangerous SVG / XSS payload
    const badUpload = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/documents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          title: 'Malicious Payload',
          fileName: 'exploit.svg',
          mimeType: 'image/svg+xml',
          contentBase64: Buffer.from('<svg onload="alert(1)"/>').toString(
            'base64',
          ),
        },
      },
    );
    assert.equal(badUpload.status, 400);

    // Upload clean Land Registry Search Report (shared with BUYER)
    const searchUpload = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/documents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          title: 'Certified Lagos Land Registry Search Report',
          fileName: 'lrs-search-ikoyi.pdf',
          mimeType: 'application/pdf',
          category: 'SEARCH_REPORT',
          contentBase64: Buffer.from(
            '%PDF-1.4 Certified Clean Land Registry Search LRS/IKY/2026/9921',
          ).toString('base64'),
          extractedTextHint:
            'Land Registry Search Report Ref LRS/IKY/2026/9921. Vendor: Lagoon Crest Developments Ltd. Purchaser: Adaeze Nwosu.',
          visibilityScope: 'SELECTED_PARTY_ROLES',
          visibleToPartyRoles: ['CLIENT', 'BUYER', 'EXTERNAL_COUNSEL'],
        },
      },
    );
    assert.equal(searchUpload.status, 201);
    titleSearchDoc = searchUpload.body;

    // Upload Draft Deed of Assignment triggering AI obligation proposal -> MUST stay quarantined!
    const deedUpload = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/documents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          title: "Deed of Assignment & Governor's Consent Undertaking",
          fileName: 'deed-of-assignment.pdf',
          mimeType: 'application/pdf',
          contentBase64: Buffer.from(
            "%PDF-1.4 Deed of Assignment requiring Governor's Consent by 2027-01-15",
          ).toString('base64'),
          extractedTextHint:
            "Deed of Assignment. Vendor: Lagoon Crest Developments Ltd (RC-1849201). Buyer: Adaeze Nwosu. Governor's Consent and Stamp Duties must be perfected by 2027-01-15.",
          visibilityScope: 'INTERNAL_ONLY',
        },
      },
    );
    assert.equal(deedUpload.status, 201);
    deedDraftDoc = deedUpload.body;
    assert.equal(deedDraftDoc.aiExtraction.reviewStatus, 'PENDING_REVIEW');
    assert.ok(deedDraftDoc.aiExtraction.proposedObligations.length >= 1);

    // Check dossier BEFORE human review: obligations MUST be empty!
    const dossierBefore = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
      },
    );
    assert.equal(dossierBefore.body.obligations.length, 0);

    // Paralegal Kemi logs in and attempts to verify AI extraction -> MUST fail with 403!
    const kemiLogin = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
      method: 'POST',
      body: {
        email: 'kemi@alukolaw.ng',
        password: 'ParalegalPassword!2026',
        totpCode: generateTotpCode(paralegalKemi.totpSecretBase32),
      },
    });
    const kemiApproveAttempt = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/ai-extractions/${deedDraftDoc.aiExtraction.id}/review`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${kemiLogin.body.accessToken}` },
        body: { decision: 'VERIFIED' },
      },
    );
    assert.equal(kemiApproveAttempt.status, 403);

    // Managing Partner completes Step-Up MFA and verifies AI extraction -> obligation materializes!
    const stepUpAi = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'ai:review_verify',
      },
    });
    const partnerApprove = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/ai-extractions/${deedDraftDoc.aiExtraction.id}/review`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpAi.body.stepUpToken,
        },
        body: {
          decision: 'VERIFIED',
          reviewerNotes: 'Checked Clause 8.2 against original engrossed deed.',
        },
      },
    );
    assert.equal(partnerApprove.status, 201);
    assert.ok(partnerApprove.body.createdObligationIds.length >= 1);

    // Verify PostgreSQL WORM protection: appPool CANNOT delete or mutate document_versions!
    await assert.rejects(
      () =>
        appPool.query('DELETE FROM document_versions WHERE id = $1', [
          titleSearchDoc.versionId,
        ]),
      /permission denied|WORM_VIOLATION/i,
    );
  });

  it('5. enforces Unified Cross-Firm Portal, Party-Role ABAC & Milestone-Gated Payment Staging', async () => {
    const milestone1Id = matterIkoyi.seededMilestones[0].id;

    // Create Tranche 1 Payment Stage gated on Milestone 1 (initially PENDING)
    const stageCreate = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/payment-stages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          stageName: 'Tranche 1 — Post-Title Verification Deposit (10%)',
          sequenceOrder: 1,
          amountMinor: 4_500_000_000,
          currency: 'NGN',
          beneficiaryLabel: 'Aluko & Partners Client Trust Escrow',
          escrowOrAccountInstructions: 'Zenith Bank Trust A/C 1019928471',
          prerequisiteMilestoneIds: [milestone1Id],
          visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
        },
      },
    );
    assert.equal(stageCreate.status, 201);
    assert.equal(stageCreate.body.status, 'LOCKED_PENDING_MILESTONES');
    const stage1Id = stageCreate.body.paymentStageId;

    // Register Buyer Adaeze on Firm A's Property Matter AND Firm B's Compliance Matter ("One Client, One Portal")
    const addBuyerFirmA = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/parties`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          email: 'adaeze@investor.ng',
          fullName: 'Adaeze Nwosu',
          partyRole: 'BUYER',
          sensitiveTaxOrRegId: 'TIN-NG-99281744',
          portalAccessEnabled: true,
          canSubmitQuarantinedIntake: true,
          portalInitialPassword: 'AdaezePortalPassword!2026',
        },
      },
    );
    assert.equal(addBuyerFirmA.status, 201);

    const addClientFirmB = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterFirmBCompliance.matterId}/parties`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmB.accessToken}` },
        body: {
          email: 'adaeze@investor.ng',
          fullName: 'Adaeze Nwosu',
          partyRole: 'CLIENT',
          portalAccessEnabled: true,
          canSubmitQuarantinedIntake: false,
        },
      },
    );
    assert.equal(addClientFirmB.status, 201);
    assert.equal(addClientFirmB.body.reusedUnifiedIdentity, true);

    // Register Transaction Agent on Firm A's Property Matter (read-only, no financial access)
    await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/parties`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          email: 'agent@lagosrealty.ng',
          fullName: 'Segun Realty Agent',
          partyRole: 'AGENT',
          portalAccessEnabled: true,
          canSubmitQuarantinedIntake: false,
          portalInitialPassword: 'AgentPortalPassword!2026',
        },
      },
    );

    // Single login to Unified Client Portal as Adaeze -> sees BOTH Firm A & Firm B matters!
    const adaezeLogin = await apiFetch(baseUrl, '/api/v1/auth/login-portal', {
      method: 'POST',
      body: {
        email: 'adaeze@investor.ng',
        password: 'AdaezePortalPassword!2026',
      },
    });
    assert.equal(adaezeLogin.status, 201);
    const adaezeToken = adaezeLogin.body.accessToken;

    // Portal token MUST be rejected on Workspace staff endpoints
    const portalVsWorkspace = await apiFetch(baseUrl, '/api/v1/matters', {
      headers: { Authorization: `Bearer ${adaezeToken}` },
    });
    assert.equal(portalVsWorkspace.status, 403);

    const myMatters = await apiFetch(baseUrl, '/api/v1/portal/matters', {
      headers: { Authorization: `Bearer ${adaezeToken}` },
    });
    assert.equal(myMatters.status, 200);
    assert.equal(myMatters.body.matterCount, 2);

    // Before Milestone 1 is verified: Buyer sees stage LOCKED and escrowInstructions === null!
    const buyerViewLocked = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${adaezeToken}` },
      },
    );
    assert.equal(buyerViewLocked.status, 200);
    assert.equal(buyerViewLocked.body.paymentStages.length, 1);
    assert.equal(
      buyerViewLocked.body.paymentStages[0].status,
      'LOCKED_PENDING_MILESTONES',
    );
    assert.equal(
      buyerViewLocked.body.paymentStages[0].escrowInstructions,
      null,
    );
    // INTERNAL_ONLY Deed Draft MUST NOT appear in Buyer's sharedDocuments!
    assert.equal(buyerViewLocked.body.sharedDocuments.length, 1);
    assert.equal(
      buyerViewLocked.body.sharedDocuments[0].id,
      titleSearchDoc.documentId,
    );

    // Agent logs into Portal -> sees ZERO payment stages and ZERO buyer-only search docs, and is blocked from intake drops!
    const agentLogin = await apiFetch(baseUrl, '/api/v1/auth/login-portal', {
      method: 'POST',
      body: {
        email: 'agent@lagosrealty.ng',
        password: 'AgentPortalPassword!2026',
      },
    });
    const agentView = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${agentLogin.body.accessToken}` },
      },
    );
    assert.equal(agentView.body.paymentStages.length, 0);
    assert.equal(agentView.body.sharedDocuments.length, 0);

    const agentDropAttempt = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}/intake-drops`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentLogin.body.accessToken}` },
        body: {
          title: 'Unauthorized Agent File',
          fileName: 'note.pdf',
          mimeType: 'application/pdf',
          purpose: 'OTHER',
          contentBase64: Buffer.from('%PDF-1.4 test').toString('base64'),
        },
      },
    );
    assert.equal(agentDropAttempt.status, 403);

    // Now Managing Partner verifies Milestone 1 with Step-Up MFA + WORM Evidence!
    const stepUpMs = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'milestone:verify',
      },
    });
    const verifyMs = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/milestones/${milestone1Id}/verify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpMs.body.stepUpToken,
        },
        body: {
          evidenceDocumentVersionId: titleSearchDoc.versionId,
          verificationNotes:
            'Official Lagos Land Registry search confirmed zero encumbrances.',
        },
      },
    );
    assert.equal(verifyMs.status, 201);
    assert.deepEqual(verifyMs.body.unlockedStageIds, [stage1Id]);

    // Buyer refreshes Portal -> Tranche 1 is now READY_FOR_PAYMENT and escrow account is decrypted!
    const buyerViewUnlocked = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}`,
      {
        headers: { Authorization: `Bearer ${adaezeToken}` },
      },
    );
    assert.equal(
      buyerViewUnlocked.body.paymentStages[0].status,
      'READY_FOR_PAYMENT',
    );
    assert.equal(
      buyerViewUnlocked.body.paymentStages[0].escrowInstructions,
      'Zenith Bank Trust A/C 1019928471',
    );

    // Buyer submits Quarantined Payment Receipt -> lawyer promotes to WORM Vault & verifies payment stage!
    const buyerDrop = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}/intake-drops`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adaezeToken}` },
        body: {
          title: 'Zenith Transfer Receipt — Tranche 1',
          fileName: 'tranche1-receipt.pdf',
          mimeType: 'application/pdf',
          purpose: 'PAYMENT_RECEIPT',
          linkedPaymentStageId: stage1Id,
          contentBase64: Buffer.from(
            '%PDF-1.4 NIP Session 000013261204991827 NGN 45,000,000',
          ).toString('base64'),
        },
      },
    );
    assert.equal(buyerDrop.status, 201);
    assert.equal(buyerDrop.body.status, 'QUARANTINED_PENDING_REVIEW');

    const promoteRes = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/intake-drops/${buyerDrop.body.intakeId}/review`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          decision: 'PROMOTED_TO_VAULT',
          category: 'PAYMENT_RECEIPT',
          visibilityScope: 'SELECTED_PARTY_ROLES',
          visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
        },
      },
    );
    assert.equal(promoteRes.status, 201);

    const stepUpPay = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'payment_stage:verify',
      },
    });
    const verifyPay = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/payment-stages/${stage1Id}/verify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpPay.body.stepUpToken,
        },
        body: {
          receiptDocumentVersionId: promoteRes.body.promotedVersionId,
        },
      },
    );
    assert.equal(verifyPay.status, 201);
    assert.equal(verifyPay.body.status, 'LAWYER_VERIFIED');
  });

  it('6. verifies security audit fixes: MFA bypass/replay blocks, encrypted TOTP, live revocation, polyglot & UUID guards, AI idempotency, cross-module AAD re-encryption & internal milestone zero-leakage', async () => {
    // A. TOTP secrets are AES-256-GCM encrypted at rest in PostgreSQL (never plaintext Base32)
    const rawUserRow = await adminPool.query(
      'SELECT totp_secret_encrypted FROM users WHERE id = $1',
      [firmA.user.id],
    );
    assert.match(
      String(rawUserRow.rows[0].totp_secret_encrypted),
      /^v1\$/,
    );

    // B. Portal login CANNOT bypass MFA when totp_enabled = true by omitting totpCode
    const portalMfaBypassAttempt = await apiFetch(
      baseUrl,
      '/api/v1/auth/login-portal',
      {
        method: 'POST',
        body: {
          email: 'funke@alukolaw.ng',
          password: 'StrongManagingPartner!2026',
        },
      },
    );
    assert.equal(portalMfaBypassAttempt.status, 401);
    assert.match(
      String(portalMfaBypassAttempt.body.message),
      /MFA_TOTP_REQUIRED/,
    );

    // C. Replaying Partner Tunde's already-consumed login TOTP code in the same 30s window is blocked!
    // (Log in fresh first so the replay is independent of how long earlier tests took.)
    const tundeCode = generateTotpCode(partnerTunde.totpSecretBase32);
    const tundeFresh = await apiFetch(baseUrl, '/api/v1/auth/login-workspace', {
      method: 'POST',
      body: {
        email: 'tunde@alukolaw.ng',
        password: 'PartnerPassword!2026',
        totpCode: tundeCode,
      },
    });
    assert.equal(tundeFresh.status, 201);
    const tundeOtpReplay = await apiFetch(
      baseUrl,
      '/api/v1/auth/login-workspace',
      {
        method: 'POST',
        body: {
          email: 'tunde@alukolaw.ng',
          password: 'PartnerPassword!2026',
          totpCode: tundeCode,
        },
      },
    );
    assert.equal(tundeOtpReplay.status, 401);
    assert.match(
      String(tundeOtpReplay.body.message),
      /MFA_TOTP_REPLAY_BLOCKED/,
    );

    // D. Malformed UUID route param returns 400 Bad Request instead of 500 PostgreSQL syntax error
    const badUuidRes = await apiFetch(
      baseUrl,
      '/api/v1/matters/not-a-valid-uuid',
      {
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
      },
    );
    assert.equal(badUuidRes.status, 400);

    // E. Polyglot script disguised as application/pdf (or missing %PDF- magic bytes) is rejected
    const polyglotRes = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/documents`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          title: 'Fake PDF Polyglot',
          fileName: 'spoof.pdf',
          mimeType: 'application/pdf',
          contentBase64: Buffer.from(
            '<html><script>alert(document.cookie)</script></html>',
          ).toString('base64'),
        },
      },
    );
    assert.equal(polyglotRes.status, 400);

    // F. Double-reviewing an already finalized AI extraction returns 409 Conflict (no duplicate obligations!)
    const stepUpAiDup = await apiFetch(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      headers: { Authorization: `Bearer ${firmA.accessToken}` },
      body: {
        totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
        purpose: 'ai:review_verify',
      },
    });
    const doubleReview = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/ai-extractions/${deedDraftDoc.aiExtraction.id}/review`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpAiDup.body.stepUpToken,
        },
        body: { decision: 'VERIFIED' },
      },
    );
    assert.equal(doubleReview.status, 409);

    // G. Live staff deactivation immediately revokes existing Workspace JWTs
    const kemiTokenRes = await adminPool.query(
      'UPDATE users SET last_login_totp_step = NULL WHERE id = $1',
      [paralegalKemi.userId],
    );
    assert.ok(kemiTokenRes);
    const kemiFreshLogin = await apiFetch(
      baseUrl,
      '/api/v1/auth/login-workspace',
      {
        method: 'POST',
        body: {
          email: 'kemi@alukolaw.ng',
          password: 'ParalegalPassword!2026',
          totpCode: generateTotpCode(paralegalKemi.totpSecretBase32),
        },
      },
    );
    assert.equal(kemiFreshLogin.status, 201);
    await adminPool.query(
      'UPDATE tenant_members SET is_active = false WHERE tenant_id = $1 AND user_id = $2',
      [firmA.tenant.id, paralegalKemi.userId],
    );
    const kemiRevokedCheck = await apiFetch(baseUrl, '/api/v1/matters', {
      headers: { Authorization: `Bearer ${kemiFreshLogin.body.accessToken}` },
    });
    assert.equal(kemiRevokedCheck.status, 401);

    // H. Cross-module handoff (PROPERTY -> CONTRACTS) re-encrypts party PII under targetMatterId AAD & carries WORM docs!
    const enableContracts = await apiFetch(
      baseUrl,
      '/api/v1/auth/tenant/modules',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: { module: 'CONTRACTS' },
      },
    );
    assert.equal(enableContracts.status, 201);

    const handoffRes = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/cross-module-handoff`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          targetModule: 'CONTRACTS',
          linkType: 'PROPERTY_TO_CONTRACTS',
          newMatterTitle: 'Banana Island Facility Management SLA',
          newMatterReferenceCode: 'LOS-NG-2026-SLA-01',
          carryOverDocumentIds: [titleSearchDoc.documentId],
        },
      },
    );
    assert.equal(handoffRes.status, 201);
    assert.equal(handoffRes.body.carriedDocumentIds.length, 1);

    const targetDossier = await apiFetch(
      baseUrl,
      `/api/v1/matters/${handoffRes.body.targetMatterId}`,
      {
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
      },
    );
    assert.equal(targetDossier.status, 200);
    const carriedBuyer = targetDossier.body.parties.find(
      (p) => p.email === 'adaeze@investor.ng',
    );
    assert.equal(carriedBuyer.sensitiveTaxOrRegId, 'TIN-NG-99281744');
    assert.equal(targetDossier.body.documents.length, 1);

    // I. INTERNAL_ONLY prerequisite milestone gates Portal payment stage without leaking hidden milestone UUIDs
    const internalMs = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/milestones`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          title: 'Internal Managing Partner AML Sign-off',
          sequenceOrder: 10,
          visibilityScope: 'INTERNAL_ONLY',
          visibleToPartyRoles: [],
        },
      },
    );
    assert.equal(internalMs.status, 201);

    const stageInternalGate = await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/payment-stages`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          stageName: 'Tranche 2 — Post-AML Escrow Stage',
          sequenceOrder: 2,
          amountMinor: 9_000_000_000,
          currency: 'NGN',
          beneficiaryLabel: 'Aluko Trust Escrow',
          escrowOrAccountInstructions: 'GTBank Escrow A/C 0123998877',
          prerequisiteMilestoneIds: [internalMs.body.milestoneId],
          visibleToPartyRoles: ['BUYER'],
        },
      },
    );
    assert.equal(stageInternalGate.status, 201);

    const buyerPortalLogin2 = await apiFetch(
      baseUrl,
      '/api/v1/auth/login-portal',
      {
        method: 'POST',
        body: {
          email: 'adaeze@investor.ng',
          password: 'AdaezePortalPassword!2026',
        },
      },
    );
    const buyerCheckInternalGate = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}`,
      {
        headers: {
          Authorization: `Bearer ${buyerPortalLogin2.body.accessToken}`,
        },
      },
    );
    const t2Locked = buyerCheckInternalGate.body.paymentStages.find(
      (s) => s.id === stageInternalGate.body.paymentStageId,
    );
    assert.equal(t2Locked.unlockedForPayment, false);
    assert.equal(t2Locked.escrowInstructions, null);
    // INTERNAL_ONLY milestone UUID must NOT be leaked in blockingMilestoneIds!
    assert.deepEqual(t2Locked.blockingMilestoneIds, []);

    // Verify the INTERNAL_ONLY milestone -> Portal now sees Tranche 2 unlocked cleanly!
    const stepUpInternalMs = await apiFetch(
      baseUrl,
      '/api/v1/auth/mfa/step-up',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
        body: {
          totpCode: await freshStepUpTotp(firmA.mfaProvisioning.totpSecretBase32),
          purpose: 'milestone:verify',
        },
      },
    );
    await apiFetch(
      baseUrl,
      `/api/v1/matters/${matterIkoyi.matterId}/milestones/${internalMs.body.milestoneId}/verify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${firmA.accessToken}`,
          'X-Step-Up-Token': stepUpInternalMs.body.stepUpToken,
        },
        body: {
          evidenceDocumentVersionId: titleSearchDoc.versionId,
          verificationNotes: 'Internal AML clearance signed.',
        },
      },
    );

    const buyerCheckInternalUnlocked = await apiFetch(
      baseUrl,
      `/api/v1/portal/matters/${matterIkoyi.matterId}`,
      {
        headers: {
          Authorization: `Bearer ${buyerPortalLogin2.body.accessToken}`,
        },
      },
    );
    const t2Unlocked = buyerCheckInternalUnlocked.body.paymentStages.find(
      (s) => s.id === stageInternalGate.body.paymentStageId,
    );
    assert.equal(t2Unlocked.unlockedForPayment, true);
    assert.equal(t2Unlocked.escrowInstructions, 'GTBank Escrow A/C 0123998877');
  });

  it('7. verifies unbroken HMAC hash-chained audit ledger & catches rogue superuser DB tampering', async () => {
    // 1. Intact audit chain across both WORKSPACE and PORTAL events must pass cryptographic verification
    const auditOk = await apiFetch(
      baseUrl,
      '/api/v1/auth/security/audit-verify',
      {
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
      },
    );
    assert.equal(auditOk.status, 200);
    assert.equal(auditOk.body.verification.valid, true);
    assert.ok(auditOk.body.verification.checkedCount >= 10);

    // 2. Runtime app role CANNOT update or delete audit_events
    await assert.rejects(
      () =>
        appPool.query(
          "UPDATE audit_events SET action = 'FORGED' WHERE tenant_id = $1 AND seq_no = 2",
          [firmA.tenant.id],
        ),
      /permission denied/i,
    );

    // 3. Simulate a rogue DBA / superuser modifying row seq_no = 3 directly via adminPool
    await adminPool.query(
      `UPDATE audit_events
       SET canonical_payload_json = '{"forged":true}'
       WHERE tenant_id = $1 AND seq_no = 3`,
      [firmA.tenant.id],
    );

    // 4. Cryptographic Audit Verifier MUST immediately detect the tampering at seq_no = 3!
    const auditTampered = await apiFetch(
      baseUrl,
      '/api/v1/auth/security/audit-verify',
      {
        headers: { Authorization: `Bearer ${firmA.accessToken}` },
      },
    );
    assert.equal(auditTampered.status, 200);
    assert.equal(auditTampered.body.verification.valid, false);
    assert.equal(auditTampered.body.verification.brokenAtSeqNo, 3);
  });
});
