import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DUMMY_PASSWORD_HASH,
  GENESIS_AUDIT_HASH,
  canonicalizeJson,
  computeAuditEntryHash,
  decryptRootSecret,
  decryptSensitiveField,
  encryptRootSecret,
  encryptSensitiveField,
  generateTotpCode,
  generateTotpSecret,
  generateWrappedTenantDek,
  hashPassword,
  sha256Hex,
  unwrapTenantDek,
  verifyAuditHashChain,
  verifyPassword,
  verifySha256Integrity,
  verifyTotpCode,
  verifyTotpCodeWithStep,
  type PersistedAuditChainEntry,
} from './index.js';

const TEST_KEK =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('@legalos/crypto cryptographic controls', () => {
  it('hashes and verifies passwords with scrypt in constant time', async () => {
    const hash = await hashPassword('CorrectHorseBatteryStaple!2026');
    assert.equal(await verifyPassword('CorrectHorseBatteryStaple!2026', hash), true);
    assert.equal(await verifyPassword('WrongPassword!2026', hash), false);
  });

  it('binds per-tenant DEKs and sensitive fields to tenant + matter AAD context', () => {
    const tenantA = '11111111-1111-4111-8111-111111111111';
    const tenantB = '22222222-2222-4222-8222-222222222222';
    const matter1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const matter2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const { wrappedDek, dekBuffer } = generateWrappedTenantDek(TEST_KEK, tenantA);
    const unwrapped = unwrapTenantDek(TEST_KEK, tenantA, wrappedDek);
    assert.deepEqual(unwrapped, dekBuffer);

    // Attempting to unwrap Tenant A's DEK under Tenant B's AAD must throw
    assert.throws(() => unwrapTenantDek(TEST_KEK, tenantB, wrappedDek));

    const ct = encryptSensitiveField(unwrapped, 'CAC-RC-1984723 / TIN-99812', {
      tenantId: tenantA,
      matterId: matter1,
      fieldPurpose: 'party_tax_id',
    });

    assert.equal(
      decryptSensitiveField(unwrapped, ct, {
        tenantId: tenantA,
        matterId: matter1,
        fieldPurpose: 'party_tax_id',
      }),
      'CAC-RC-1984723 / TIN-99812',
    );

    // Transplanting ciphertext to another matter or field purpose must fail GCM authentication
    assert.throws(() =>
      decryptSensitiveField(unwrapped, ct, {
        tenantId: tenantA,
        matterId: matter2,
        fieldPurpose: 'party_tax_id',
      }),
    );
  });

  it('verifies WORM SHA-256 chain-of-custody digests and detects 1-bit tampering', () => {
    const original = Buffer.from('Deed of Assignment — Plot 14 Ikoyi Foreshore');
    const digest = sha256Hex(original);
    assert.equal(verifySha256Integrity(original, digest), true);
    const altered = Buffer.from('Deed of Assignment — Plot 15 Ikoyi Foreshore');
    assert.equal(verifySha256Integrity(altered, digest), false);
  });

  it('builds and verifies an HMAC hash-chained audit ledger and catches DB tampering', () => {
    const secret = 'audit-hmac-secret-for-unit-tests-only-64-chars-long-1234567890';
    const tenantId = '11111111-1111-4111-8111-111111111111';

    const e1Base = {
      seqNo: 1,
      prevHash: GENESIS_AUDIT_HASH,
      tenantId,
      matterId: 'm-1',
      actorUserId: 'u-1',
      actorMode: 'WORKSPACE' as const,
      action: 'DOCUMENT_UPLOADED',
      entityType: 'document_version',
      entityId: 'dv-1',
      evidenceSha256: sha256Hex('file-bytes'),
      canonicalPayloadJson: canonicalizeJson({ fileName: 'c-of-o.pdf' }),
      occurredAtIso: '2026-12-04T20:00:00.000Z',
    };
    const e1: PersistedAuditChainEntry = {
      ...e1Base,
      entryHash: computeAuditEntryHash(secret, e1Base),
    };

    const e2Base = {
      seqNo: 2,
      prevHash: e1.entryHash,
      tenantId,
      matterId: 'm-1',
      actorUserId: 'u-1',
      actorMode: 'WORKSPACE' as const,
      action: 'AI_EXTRACTION_VERIFIED',
      entityType: 'ai_extraction',
      entityId: 'ai-1',
      evidenceSha256: e1.evidenceSha256,
      canonicalPayloadJson: canonicalizeJson({ decision: 'VERIFIED' }),
      occurredAtIso: '2026-12-04T20:05:00.000Z',
    };
    const e2: PersistedAuditChainEntry = {
      ...e2Base,
      entryHash: computeAuditEntryHash(secret, e2Base),
    };

    const validCheck = verifyAuditHashChain(secret, [e1, e2]);
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.checkedCount, 2);

    // Simulate direct SQL tampering on row 1
    const tamperedE1: PersistedAuditChainEntry = {
      ...e1,
      canonicalPayloadJson: canonicalizeJson({ fileName: 'forged-c-of-o.pdf' }),
    };
    const brokenCheck = verifyAuditHashChain(secret, [tamperedE1, e2]);
    assert.equal(brokenCheck.valid, false);
    assert.equal(brokenCheck.brokenAtSeqNo, 1);
  });

  it('generates and validates RFC 6238 TOTP MFA codes', () => {
    const secret = generateTotpSecret();
    const fixedTime = 1_765_000_000_000;
    const code = generateTotpCode(secret, fixedTime);
    assert.equal(verifyTotpCode(secret, code, fixedTime), true);
    assert.equal(verifyTotpCode(secret, code, fixedTime + 25_000), true);
    assert.equal(verifyTotpCode(secret, code, fixedTime + 120_000), false);

    const stepRes = verifyTotpCodeWithStep(secret, code, fixedTime);
    assert.equal(stepRes.valid, true);
    assert.equal(stepRes.matchedStep, Math.floor(fixedTime / 1000 / 30));
  });

  it('encrypts user TOTP secrets under Master KEK with user-bound AAD and runs dummy scrypt safely', async () => {
    const secret = generateTotpSecret();
    const wrapped = encryptRootSecret(TEST_KEK, secret, 'legalos:user-totp:u-1');
    assert.equal(
      decryptRootSecret(TEST_KEK, wrapped, 'legalos:user-totp:u-1'),
      secret,
    );
    assert.throws(() =>
      decryptRootSecret(TEST_KEK, wrapped, 'legalos:user-totp:u-2'),
    );
    assert.equal(await verifyPassword('AnyAttempt!123', DUMMY_PASSWORD_HASH), false);
  });
});
