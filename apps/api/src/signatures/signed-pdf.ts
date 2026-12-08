import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { safe, textPages, truncate, wrap } from '../evidence/bundle-pdf.js';

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;

export class SignedPdfError extends Error {}

export interface SignedPdfSigner {
  position: number;
  displayName: string;
  email: string;
  kind: 'STAFF' | 'CLIENT';
  typedName: string;
  signaturePng: Buffer | null;
  signedAt: Date;
  authMethod: 'PORTAL_SIGN_IN' | 'STAFF_AUTHENTICATOR';
  ipAddress: string | null;
}

export interface SignedPdfMeta {
  requestId: string;
  title: string;
  firmName: string;
  matterReference: string;
  fileName: string;
  sourceSha256: string;
  consentText: string;
}

const lagosTime = (d: Date) =>
  d.toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }) + ' WAT';

const METHOD_LABEL = {
  PORTAL_SIGN_IN: 'Signed in to the LegalOS client portal',
  STAFF_AUTHENTICATOR: 'Signed in to LegalOS and confirmed with an authenticator code',
} as const;

/** Checks a PDF can be opened and stamped, before anyone is asked to sign it. */
export async function assertSignablePdf(bytes: Buffer): Promise<number> {
  try {
    const doc = await PDFDocument.load(bytes);
    const n = doc.getPageCount();
    if (n < 1) throw new SignedPdfError('The PDF has no pages.');
    return n;
  } catch (err) {
    if (err instanceof SignedPdfError) throw err;
    throw new SignedPdfError('This PDF cannot be signed: it may be password-protected or damaged. Save an unprotected copy and upload it again.');
  }
}

/** Renders plain text (e.g. a final s.84 certificate) as an A4 PDF ready to sign. */
export async function textToPdf(title: string, text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
  doc.setTitle(safe(title));
  textPages(doc, text, font, bold, 11.5);
  return Buffer.from(await doc.save());
}

/**
 * The signed copy: every original page carries a small footer, and a signing
 * certificate is added at the end with each signature, how each signer was
 * identified, and the fingerprint of the document they signed.
 */
export async function buildSignedPdf(source: Buffer, meta: SignedPdfMeta, signers: SignedPdfSigner[]): Promise<Buffer> {
  const doc = await PDFDocument.load(source);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ref = meta.requestId.slice(0, 8).toUpperCase();
  const originalPages = doc.getPages();
  const total = originalPages.length;
  const names = signers.map((s) => s.typedName).join(', ');
  originalPages.forEach((page, i) => {
    const { width } = page.getSize();
    const text = truncate(`Electronically signed by ${names} - LegalOS ref ${ref} - page ${i + 1} of ${total}`, font, 7, width - 40);
    page.drawRectangle({ x: 18, y: 6, width: width - 36, height: 13, color: rgb(1, 1, 1), opacity: 0.85 });
    page.drawText(text, { x: 22, y: 10, size: 7, font, color: rgb(0.25, 0.25, 0.3) });
  });

  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;
  const line = (t: string, f: PDFFont = font, size = 10, color = rgb(0.1, 0.1, 0.15)) => {
    for (const l of wrap(t, f, size, A4[0] - MARGIN * 2)) {
      if (y < MARGIN + 20) {
        page = doc.addPage(A4);
        y = A4[1] - MARGIN;
      }
      page.drawText(l, { x: MARGIN, y, size, font: f, color });
      y -= size * 1.45;
    }
  };
  const gap = (h: number) => {
    y -= h;
  };

  line('Signing certificate', bold, 16);
  gap(6);
  line(meta.title, bold, 11);
  line(`${meta.firmName} - matter ${meta.matterReference}`);
  line(`Reference: ${meta.requestId}`);
  line(`Document signed: ${meta.fileName} (${total} page${total === 1 ? '' : 's'})`);
  line(`SHA-256 of the document as signed: ${meta.sourceSha256}`, font, 9);
  gap(4);
  line(
    'Each signer viewed the document identified by the fingerprint above and agreed to the statement below before signing. ' +
      'Any change to those pages would change the fingerprint.',
    font,
    9,
    rgb(0.3, 0.3, 0.35),
  );
  line(`"${meta.consentText}"`, font, 9, rgb(0.3, 0.3, 0.35));
  gap(10);

  for (const s of signers) {
    const needed = s.signaturePng ? 150 : 100;
    if (y - needed < MARGIN) {
      page = doc.addPage(A4);
      y = A4[1] - MARGIN;
    }
    page.drawLine({ start: { x: MARGIN, y: y + 6 }, end: { x: A4[0] - MARGIN, y: y + 6 }, thickness: 0.5, color: rgb(0.7, 0.7, 0.75) });
    gap(8);
    line(`Signer ${s.position}: ${s.displayName} (${s.kind === 'STAFF' ? 'firm' : 'client'})`, bold, 11);
    if (s.signaturePng) {
      try {
        const img = await doc.embedPng(s.signaturePng);
        const scale = Math.min(220 / img.width, 70 / img.height, 1);
        const w = img.width * scale;
        const h = img.height * scale;
        page.drawImage(img, { x: MARGIN, y: y - h, width: w, height: h });
        gap(h + 6);
      } catch {
        line('(drawn signature could not be shown)', font, 9);
      }
    }
    line(`Typed name: ${s.typedName}`);
    line(`Email: ${s.email}`);
    line(`Signed: ${lagosTime(s.signedAt)}`);
    line(`Identified by: ${METHOD_LABEL[s.authMethod]}`);
    if (s.ipAddress) line(`IP address: ${s.ipAddress}`);
    gap(8);
  }
  gap(6);
  line(
    'LegalOS records who signed and when; it does not give legal advice on whether a document may be signed electronically.',
    font,
    8,
    rgb(0.4, 0.4, 0.45),
  );
  doc.setTitle(safe(`${meta.title} (signed)`));
  doc.setProducer('LegalOS');
  return Buffer.from(await doc.save());
}
