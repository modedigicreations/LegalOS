import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CreateSignatureRequestSchema, SignDocumentSchema } from './signatures.js';

const uuid = '3f1c2b9e-7a44-4c1e-9d2a-0b5e6f7a8c9d';
const uuid2 = '9a1c2b9e-7a44-4c1e-9d2a-0b5e6f7a8c9d';
const sha = 'a'.repeat(64);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('signature requests', () => {
  it('needs one to ten distinct signers', () => {
    assert.ok(CreateSignatureRequestSchema.safeParse({ documentVersionId: uuid, signers: [{ kind: 'STAFF', userId: uuid }] }).success);
    assert.ok(!CreateSignatureRequestSchema.safeParse({ documentVersionId: uuid, signers: [] }).success);
    assert.ok(
      !CreateSignatureRequestSchema.safeParse({
        documentVersionId: uuid,
        signers: [
          { kind: 'CLIENT', partyId: uuid2 },
          { kind: 'CLIENT', partyId: uuid2 },
        ],
      }).success,
    );
    const many = Array.from({ length: 11 }, (_, i) => ({ kind: 'STAFF', userId: `${uuid.slice(0, -2)}${String(i).padStart(2, '0')}` }));
    assert.ok(!CreateSignatureRequestSchema.safeParse({ documentVersionId: uuid, signers: many }).success);
  });
});

describe('signing', () => {
  it('needs consent, a name and the fingerprint of the document read', () => {
    assert.ok(SignDocumentSchema.safeParse({ typedName: 'Chidi Okoro', consent: true, documentSha256: sha }).success);
    assert.ok(!SignDocumentSchema.safeParse({ typedName: 'Chidi Okoro', consent: false, documentSha256: sha }).success);
    assert.ok(!SignDocumentSchema.safeParse({ typedName: 'C', consent: true, documentSha256: sha }).success);
    assert.ok(!SignDocumentSchema.safeParse({ typedName: 'Chidi Okoro', consent: true, documentSha256: 'xyz' }).success);
  });
  it('accepts only a PNG drawing of reasonable size', () => {
    const ok = { typedName: 'Chidi Okoro', consent: true, documentSha256: sha };
    assert.ok(SignDocumentSchema.safeParse({ ...ok, signaturePng: PNG }).success);
    assert.ok(!SignDocumentSchema.safeParse({ ...ok, signaturePng: '/9j/4AAQSkZJRg==' }).success, 'JPEG refused');
    assert.ok(!SignDocumentSchema.safeParse({ ...ok, signaturePng: PNG + 'A'.repeat(300_000) }).success, 'too large');
  });
});
