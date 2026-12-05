import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify<
  string | Buffer,
  string | Buffer,
  number,
  ScryptOptions,
  Buffer
>(
  scrypt as unknown as (
    password: string | Buffer,
    salt: string | Buffer,
    keylen: number,
    options: ScryptOptions,
    callback: (err: Error | null, derivedKey: Buffer) => void,
  ) => void,
);

// ============================================================================
// 1. MEMORY-HARD PASSWORD HASHING (SCRYPT)
// ============================================================================

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('base64url');
  const derived = await scryptAsync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return `scrypt$N=16384,r=8,p=1$${salt}$${derived.toString('base64url')}`;
}

// Precomputed dummy scrypt hash used to equalize response timing when an email is unknown
const DUMMY_SCRYPT_SALT = 'AAAAAAAAAAAAAAAAAAAAAA';
const DUMMY_SCRYPT_DERIVED =
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const DUMMY_PASSWORD_HASH = `scrypt$N=16384,r=8,p=1$${DUMMY_SCRYPT_SALT}$${DUMMY_SCRYPT_DERIVED}`;

export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
  const [, , salt, expectedB64] = parts;
  if (!salt || !expectedB64) return false;
  const expected = Buffer.from(expectedB64, 'base64url');
  const derived = await scryptAsync(password, salt, expected.length, {
    N: 16384,
    r: 8,
    p: 1,
  });
  return (
    derived.length === expected.length && timingSafeEqual(derived, expected)
  );
}

// ============================================================================
// 2. PER-TENANT ENVELOPE ENCRYPTION (AES-256-GCM + AAD CONTEXT BINDING)
// ============================================================================

function parseMasterKek(masterKekHex: string): Buffer {
  const trimmed = masterKekHex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(
      'Master KEK must be a 64-character hex string (256-bit key).',
    );
  }
  return Buffer.from(trimmed, 'hex');
}

function aes256GcmEncrypt(
  key: Buffer,
  plaintext: Buffer,
  aad: string,
): string {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte key.');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1$${iv.toString('base64url')}$${authTag.toString('base64url')}$${ciphertext.toString('base64url')}`;
}

function aes256GcmDecrypt(key: Buffer, packed: string, aad: string): Buffer {
  if (key.length !== 32) {
    throw new Error('AES-256-GCM requires a 32-byte key.');
  }
  const parts = packed.split('$');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed AES-256-GCM ciphertext envelope.');
  }
  const [, ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new Error('Incomplete AES-256-GCM ciphertext envelope.');
  }
  const iv = Buffer.from(ivB64, 'base64url');
  const authTag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(ctB64, 'base64url');
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error('Invalid IV or GCM tag length.');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function generateWrappedTenantDek(
  masterKekHex: string,
  tenantId: string,
): { wrappedDek: string; dekBuffer: Buffer } {
  const kek = parseMasterKek(masterKekHex);
  const dekBuffer = randomBytes(32);
  const wrappedDek = aes256GcmEncrypt(
    kek,
    dekBuffer,
    `legalos:tenant-dek:${tenantId}`,
  );
  return { wrappedDek, dekBuffer };
}

export function unwrapTenantDek(
  masterKekHex: string,
  tenantId: string,
  wrappedDek: string,
): Buffer {
  const kek = parseMasterKek(masterKekHex);
  return aes256GcmDecrypt(kek, wrappedDek, `legalos:tenant-dek:${tenantId}`);
}

export function encryptRootSecret(
  masterKekHex: string,
  plaintext: string,
  aadContext: string,
): string {
  const kek = parseMasterKek(masterKekHex);
  return aes256GcmEncrypt(kek, Buffer.from(plaintext, 'utf8'), aadContext);
}

export function decryptRootSecret(
  masterKekHex: string,
  envelope: string,
  aadContext: string,
): string {
  const kek = parseMasterKek(masterKekHex);
  return aes256GcmDecrypt(kek, envelope, aadContext).toString('utf8');
}

export interface SensitiveFieldContext {
  tenantId: string;
  matterId?: string | null;
  fieldPurpose: string;
}

function buildFieldAad(ctx: SensitiveFieldContext): string {
  return `legalos:field:${ctx.tenantId}:${ctx.matterId ?? 'tenant-level'}:${ctx.fieldPurpose}`;
}

export function encryptSensitiveField(
  tenantDek: Buffer,
  plaintext: string,
  ctx: SensitiveFieldContext,
): string {
  return aes256GcmEncrypt(
    tenantDek,
    Buffer.from(plaintext, 'utf8'),
    buildFieldAad(ctx),
  );
}

export function decryptSensitiveField(
  tenantDek: Buffer,
  envelope: string,
  ctx: SensitiveFieldContext,
): string {
  return aes256GcmDecrypt(tenantDek, envelope, buildFieldAad(ctx)).toString(
    'utf8',
  );
}

// ============================================================================
// 3. WORM CHAIN-OF-CUSTODY DIGESTS & OPAQUE TOKENS (SHA-256)
// ============================================================================

export function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function verifySha256Integrity(
  data: Buffer | string,
  expectedHex: string,
): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(expectedHex)) return false;
  const actual = Buffer.from(sha256Hex(data), 'hex');
  const expected = Buffer.from(expectedHex.toLowerCase(), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function generateOpaqueToken(byteLength = 32): string {
  return randomBytes(byteLength).toString('base64url');
}

// ============================================================================
// 4. TAMPER-EVIDENT HASH-CHAINED AUDIT LEDGER (HMAC-SHA256)
// ============================================================================

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

export interface AuditChainInput {
  seqNo: number;
  prevHash: string;
  tenantId: string;
  matterId: string | null;
  actorUserId: string | null;
  actorMode: 'WORKSPACE' | 'PORTAL' | 'SYSTEM';
  action: string;
  entityType: string;
  entityId: string;
  evidenceSha256: string | null;
  canonicalPayloadJson: string;
  occurredAtIso: string;
}

export interface PersistedAuditChainEntry extends AuditChainInput {
  entryHash: string;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const pairs = sortedKeys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
  return `{${pairs.join(',')}}`;
}

export function computeAuditEntryHash(
  hmacSecret: string,
  entry: AuditChainInput,
): string {
  const payloadHash = sha256Hex(entry.canonicalPayloadJson);
  const preimage = [
    String(entry.seqNo),
    entry.prevHash,
    entry.tenantId,
    entry.matterId ?? '',
    entry.actorUserId ?? '',
    entry.actorMode,
    entry.action,
    entry.entityType,
    entry.entityId,
    entry.evidenceSha256 ?? '',
    payloadHash,
    entry.occurredAtIso,
  ].join('|');
  return createHmac('sha256', hmacSecret).update(preimage, 'utf8').digest('hex');
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  headHash: string;
  brokenAtSeqNo?: number;
  reason?: string;
}

export function verifyAuditHashChain(
  hmacSecret: string,
  entries: readonly PersistedAuditChainEntry[],
): AuditChainVerificationResult {
  let expectedPrevHash = GENESIS_AUDIT_HASH;
  let expectedSeq = 1;

  for (const entry of entries) {
    if (entry.seqNo !== expectedSeq) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        headHash: expectedPrevHash,
        brokenAtSeqNo: entry.seqNo,
        reason: `Sequence gap or out-of-order audit record: expected seq ${expectedSeq}, found ${entry.seqNo}.`,
      };
    }

    if (entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        headHash: expectedPrevHash,
        brokenAtSeqNo: entry.seqNo,
        reason: `Broken prevHash link at seq ${entry.seqNo}.`,
      };
    }

    const recomputed = computeAuditEntryHash(hmacSecret, entry);
    const recomputedBuf = Buffer.from(recomputed, 'hex');
    const storedBuf = Buffer.from(entry.entryHash, 'hex');
    if (
      recomputedBuf.length !== storedBuf.length ||
      !timingSafeEqual(recomputedBuf, storedBuf)
    ) {
      return {
        valid: false,
        checkedCount: expectedSeq - 1,
        headHash: expectedPrevHash,
        brokenAtSeqNo: entry.seqNo,
        reason: `Cryptographic entryHash mismatch at seq ${entry.seqNo} (record tampered).`,
      };
    }

    expectedPrevHash = entry.entryHash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    checkedCount: entries.length,
    headHash: expectedPrevHash,
  };
}

// ============================================================================
// 5. RFC 6238 TOTP MFA (BASE32 + HMAC-SHA1)
// ============================================================================

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(encoded: string): Buffer {
  const cleaned = encoded.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${char}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function buildOtpAuthUri(params: {
  secretBase32: string;
  accountEmail: string;
  issuer?: string;
}): string {
  const issuer = params.issuer ?? 'LegalOS';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(params.accountEmail)}`;
  return `otpauth://totp/${label}?secret=${params.secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotpCode(
  secretBase32: string,
  timestampMs = Date.now(),
  stepSeconds = 30,
): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac('sha1', key).update(counterBuf).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);

  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotpCodeWithStep(
  secretBase32: string,
  candidateCode: string,
  timestampMs = Date.now(),
  windowSteps = 1,
  stepSeconds = 30,
): { valid: boolean; matchedStep: number | null } {
  if (!/^\d{6}$/.test(candidateCode)) {
    return { valid: false, matchedStep: null };
  }
  const candidateBuf = Buffer.from(candidateCode, 'utf8');
  const baseCounter = Math.floor(timestampMs / 1000 / stepSeconds);
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = baseCounter + delta;
    const expected = generateTotpCode(
      secretBase32,
      step * stepSeconds * 1000,
      stepSeconds,
    );
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false, matchedStep: null };
}

export function verifyTotpCode(
  secretBase32: string,
  candidateCode: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): boolean {
  return verifyTotpCodeWithStep(
    secretBase32,
    candidateCode,
    timestampMs,
    windowSteps,
  ).valid;
}
