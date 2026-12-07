import { z } from 'zod';
import { IsoDateSchema } from './court.js';

/**
 * Electronic evidence and court bundles.
 *
 * A statement in a document produced by a computer is admissible under
 * section 84 of the Evidence Act 2011 only if the conditions in s.84(2) are
 * shown, usually by a certificate under s.84(4). LegalOS drafts that
 * certificate from facts the lawyer enters; the lawyer settles the wording and
 * the right person signs it. The Act was amended in 2023 (including on
 * electronic records), so firms must check the template against the current
 * text and their court's practice directions.
 */

export const CertificateStatusSchema = z.enum(['DRAFT', 'FINAL', 'WITHDRAWN']);
export type CertificateStatus = z.infer<typeof CertificateStatusSchema>;
export const CERTIFICATE_STATUS_LABELS: Record<CertificateStatus, string> = {
  DRAFT: 'Draft',
  FINAL: 'Final (locked)',
  WITHDRAWN: 'Withdrawn',
};

const Text = (min: number, max: number) => z.string().trim().min(min).max(max);

export const CertificateInputSchema = z
  .object({
    documentVersionIds: z.array(z.string().uuid()).min(1).max(50),
    courtCaseId: z.string().uuid().optional(),
    signatoryName: Text(2, 200),
    signatoryPosition: Text(3, 300),
    signatoryAddress: Text(5, 500).optional(),
    activities: Text(5, 1000),
    periodFrom: IsoDateSchema,
    periodTo: IsoDateSchema,
    devices: Text(5, 2000),
    manner: Text(10, 3000),
    operatedProperly: z.boolean(),
    malfunctionExplanation: Text(10, 2000).optional(),
    place: Text(2, 120),
  })
  .refine((c) => c.periodFrom <= c.periodTo, { message: 'The period must end after it starts.', path: ['periodTo'] })
  .refine((c) => c.operatedProperly || Boolean(c.malfunctionExplanation), {
    message: 'Explain why any fault did not affect the document or its accuracy (s.84(2)(c)).',
    path: ['malfunctionExplanation'],
  });
export type CertificateInput = z.infer<typeof CertificateInputSchema>;

export const WithdrawSchema = z.object({ reason: z.string().trim().min(5).max(500) });
export const SignedCopySchema = z.object({ documentVersionId: z.string().uuid() });

export interface CertificateDocumentRef {
  title: string;
  fileName: string;
  sha256: string;
  preservedOn: string; // YYYY-MM-DD
}

const longDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * The certificate text. Kept in one place so the screen, the PDF bundle and
 * the locked copy all say exactly the same thing.
 */
export function renderCertificate(
  c: CertificateInput & { dated: string },
  docs: CertificateDocumentRef[],
  caption?: { court: string; suitNumber: string; parties?: string | null } | null,
): string {
  const lines: string[] = [];
  if (caption) {
    lines.push(caption.court.toUpperCase());
    lines.push(`SUIT NO: ${caption.suitNumber}`);
    if (caption.parties) lines.push(caption.parties);
    lines.push('');
  }
  lines.push('CERTIFICATE OF AUTHENTICATION OF COMPUTER-GENERATED EVIDENCE');
  lines.push('(Section 84(4) of the Evidence Act 2011)');
  lines.push('');
  lines.push(
    `I, ${c.signatoryName}${c.signatoryAddress ? ` of ${c.signatoryAddress}` : ''}, ${c.signatoryPosition}, certify as follows:`,
  );
  lines.push('');
  let n = 1;
  const p = (s: string) => {
    lines.push(`${n}. ${s}`);
    lines.push('');
    n += 1;
  };
  p(
    `I occupy a responsible position in relation to the operation of the device(s) described below and the management of the activities for which they were used, namely ${c.activities}.`,
  );
  p(
    `This certificate relates to the following document${docs.length === 1 ? '' : 's'} (the "Document${docs.length === 1 ? '' : 's'}"), identified by title, file name and SHA-256 fingerprint:`,
  );
  docs.forEach((d, i) => {
    lines.push(`   (${String.fromCharCode(97 + (i % 26))}) ${d.title} — ${d.fileName}`);
    lines.push(`       SHA-256: ${d.sha256}`);
  });
  lines.push('');
  p(`The Document${docs.length === 1 ? ' was' : 's were'} produced in the following manner: ${c.manner}`);
  p(`Particulars of the device(s) involved in producing the Document${docs.length === 1 ? '' : 's'}: ${c.devices}`);
  p(
    `The Document${docs.length === 1 ? ' was' : 's were'} produced by the computer during the period from ${longDate(c.periodFrom)} to ${longDate(c.periodTo)}, over which the computer was used regularly to store or process information for the purposes of the activities stated above, which were regularly carried on over that period.`,
  );
  p(
    'Over that period, information of the kind contained in the Documents, or of the kind from which that information is derived, was regularly supplied to the computer in the ordinary course of those activities.',
  );
  p(
    c.operatedProperly
      ? 'Throughout the material part of that period the computer was operating properly.'
      : `Throughout the material part of that period the computer was operating properly, save that: ${c.malfunctionExplanation}. That did not affect the production of the Documents or the accuracy of their contents.`,
  );
  p(
    'The information contained in the Documents reproduces, or is derived from, information supplied to the computer in the ordinary course of those activities.',
  );
  p('The matters stated in this certificate are stated to the best of my knowledge and belief.');
  lines.push(`Dated at ${c.place} this ${longDate(c.dated)}.`);
  lines.push('');
  lines.push('');
  lines.push('______________________________');
  lines.push(c.signatoryName);
  lines.push(c.signatoryPosition);
  return lines.join('\n');
}

// ----------------------------------------------------------------------------
// Court bundles
// ----------------------------------------------------------------------------

export const BundleStatusSchema = z.enum(['DRAFT', 'FINAL']);
export type BundleStatus = z.infer<typeof BundleStatusSchema>;

export const CreateBundleSchema = z.object({
  title: Text(3, 200),
  courtCaseId: z.string().uuid().optional(),
  courtName: Text(3, 200).optional(),
  suitNumber: Text(2, 80).optional(),
  parties: Text(3, 500).optional(),
  filedBy: Text(3, 200).optional(),
  exhibitPrefix: z
    .string()
    .trim()
    .regex(/^[A-Z]{0,4}$/, 'Use up to 4 capital letters, e.g. C for the claimant.')
    .default(''),
});

export const AddBundleItemSchema = z.object({
  documentVersionId: z.string().uuid(),
  description: Text(2, 300).optional(),
  documentDate: IsoDateSchema.optional(),
  certificateId: z.string().uuid().optional(),
});

export const UpdateBundleItemSchema = z.object({
  description: Text(2, 300).optional(),
  documentDate: IsoDateSchema.nullable().optional(),
  certificateId: z.string().uuid().nullable().optional(),
  move: z.enum(['UP', 'DOWN']).optional(),
});

/** Files a bundle can carry. Word files must be saved as PDF first. */
export const BUNDLE_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'] as const;

export const exhibitLabel = (prefix: string, position: number) => `${prefix}${position}`;
