import { z } from 'zod';

/**
 * Electronic signatures on PDFs in the Matter Vault.
 *
 * Nigerian law recognises electronic signatures (Evidence Act 2011 s.93;
 * Cybercrimes Act 2015 s.17), but some documents cannot be signed this way,
 * including wills and other testamentary documents, birth and death
 * certificates, and, on some readings, court processes and affidavits. The
 * firm decides whether a document may be signed electronically.
 */

export const SignatureStatusSchema = z.enum(['PENDING', 'COMPLETED', 'DECLINED', 'CANCELLED']);
export type SignatureStatus = z.infer<typeof SignatureStatusSchema>;
export const SIGNATURE_STATUS_LABELS: Record<SignatureStatus, string> = {
  PENDING: 'Waiting for signatures',
  COMPLETED: 'Signed by everyone',
  DECLINED: 'Declined',
  CANCELLED: 'Cancelled',
};

export const SIGNATURE_CONSENT_TEXT =
  'I agree to sign this document electronically. My typed name and drawn signature are my signature, ' +
  'with the same effect as signing on paper, and I have read the document I am signing.';

export const SIGNATURE_EXCLUSIONS_NOTE =
  'Do not use electronic signatures for wills or other testamentary documents, birth or death certificates, ' +
  'family-law documents, or court processes and affidavits that must be signed in ink. Check the current law ' +
  'and your court’s practice directions before relying on one.';

const Text = (min: number, max: number) => z.string().trim().min(min).max(max);

export const SignerInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('STAFF'), userId: z.string().uuid() }),
  z.object({ kind: z.literal('CLIENT'), partyId: z.string().uuid() }),
]);
export type SignerInput = z.infer<typeof SignerInputSchema>;

export const CreateSignatureRequestSchema = z
  .object({
    documentVersionId: z.string().uuid(),
    title: Text(2, 200).optional(),
    message: Text(1, 1000).optional(),
    sequential: z.boolean().default(false),
    signers: z.array(SignerInputSchema).min(1).max(10),
  })
  .superRefine((v, ctx) => {
    const keys = v.signers.map((s) => (s.kind === 'STAFF' ? `s:${s.userId}` : `c:${s.partyId}`));
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signers'], message: 'Each signer can be added only once.' });
    }
  });
export type CreateSignatureRequest = z.infer<typeof CreateSignatureRequestSchema>;

export const CertificateSignatureRequestSchema = z.object({
  signers: z.array(SignerInputSchema).min(1).max(10),
  message: Text(1, 1000).optional(),
});

/** Base64 PNG of the drawn signature (no data: prefix), up to about 190 KB. */
const SignaturePngSchema = z
  .string()
  .max(260_000)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Signature image must be base64.')
  .refine((s) => s.startsWith('iVBORw0KGgo'), 'Signature image must be a PNG.');

export const SignDocumentSchema = z.object({
  typedName: Text(2, 120),
  signaturePng: SignaturePngSchema.optional(),
  consent: z.literal(true, { errorMap: () => ({ message: 'You must agree to sign electronically.' }) }),
  documentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
export type SignDocument = z.infer<typeof SignDocumentSchema>;

export const DeclineSignatureSchema = z.object({ reason: Text(3, 500) });
export const CancelSignatureSchema = z.object({ reason: Text(3, 500) });
