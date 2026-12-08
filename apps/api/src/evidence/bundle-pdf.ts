import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

/**
 * Builds a court bundle PDF: cover sheet, index, each exhibit stamped with its
 * label and a running page number, the s.84 certificate after the exhibits it
 * covers, and an integrity schedule of SHA-256 fingerprints at the end.
 */

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;

export interface BundlePart {
  label: string;
  description: string;
  documentDate: string | null;
  fileName: string;
  mimeType: string;
  sha256: string;
  bytes: Buffer;
  certificate: { id: string; text: string; sha256: string } | null;
}

export interface BundleMeta {
  title: string;
  courtName: string | null;
  suitNumber: string | null;
  parties: string | null;
  filedBy: string | null;
  firmName: string;
  dated: string; // YYYY-MM-DD
  draft: boolean;
}

export interface BuiltBundle {
  bytes: Buffer;
  totalPages: number;
  ranges: Array<{ label: string; pageFrom: number; pageTo: number; certificatePages: [number, number] | null }>;
}

export class BundleBuildError extends Error {}

const REPLACEMENTS: Record<string, string> = {
  '—': '-',
  '–': '-',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '•': '*',
  '₦': 'NGN ',
  '…': '...',
  ' ': ' ',
};

/** Standard PDF fonts only cover Latin-1; replace anything else so a stray character never breaks the build. */
export function safe(text: string): string {
  let out = '';
  for (const ch of text) {
    if (REPLACEMENTS[ch] !== undefined) out += REPLACEMENTS[ch];
    else if (ch === '\t') out += '    ';
    else {
      const code = ch.codePointAt(0)!;
      out += (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff) ? ch : '?';
    }
  }
  return out;
}

export function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const raw of safe(text).split(/\r?\n/)) {
    const indent = raw.match(/^ */)![0];
    const words = raw.slice(indent.length).split(/ +/);
    let line = indent;
    for (const w of words) {
      const candidate = line.trim() ? `${line} ${w}` : `${indent}${w}`;
      if (font.widthOfTextAtSize(candidate, size) <= width) {
        line = candidate;
        continue;
      }
      if (line.trim()) out.push(line);
      // A single word wider than the line (e.g. a hash) is broken by characters.
      let rest = `${indent}${w}`;
      while (font.widthOfTextAtSize(rest, size) > width) {
        let cut = rest.length - 1;
        while (cut > indent.length + 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > width) cut -= 1;
        out.push(rest.slice(0, cut));
        rest = `${indent}${rest.slice(cut)}`;
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

export function truncate(text: string, font: PDFFont, size: number, width: number): string {
  let s = safe(text);
  if (font.widthOfTextAtSize(s, size) <= width) return s;
  while (s.length > 1 && font.widthOfTextAtSize(`${s}...`, size) > width) s = s.slice(0, -1);
  return `${s}...`;
}

/** Lays text out over as many A4 pages as needed. */
export function textPages(doc: PDFDocument, text: string, font: PDFFont, bold: PDFFont, size = 10.5, heading?: string): PDFPage[] {
  const pages: PDFPage[] = [];
  const width = A4[0] - MARGIN * 2;
  const lines = wrap(text, font, size, width);
  const lead = size * 1.45;
  let page: PDFPage | null = null;
  let y = 0;
  const newPage = () => {
    page = doc.addPage(A4);
    pages.push(page);
    y = A4[1] - MARGIN - 20;
    if (heading) {
      page.drawText(safe(heading), { x: MARGIN, y, size: 12, font: bold });
      y -= 24;
    }
  };
  newPage();
  for (const line of lines) {
    if (y < MARGIN + 30) newPage();
    page!.drawText(line, { x: MARGIN, y, size, font });
    y -= lead;
  }
  return pages;
}

const longDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

const INDEX_ROWS_PER_PAGE = 30;

export async function buildBundlePdf(meta: BundleMeta, parts: BundlePart[]): Promise<BuiltBundle> {
  if (!parts.length) throw new BundleBuildError('Add at least one document to the bundle.');
  const doc = await PDFDocument.create();
  doc.setTitle(safe(meta.title));
  doc.setProducer('LegalOS');
  doc.setCreator('LegalOS');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);

  // 1. Load every exhibit first, so a bad file fails before anything is built.
  const loaded: Array<{ part: BundlePart; pdf?: PDFDocument; pageCount: number }> = [];
  for (const part of parts) {
    if (part.mimeType === 'application/pdf') {
      let pdf: PDFDocument;
      try {
        pdf = await PDFDocument.load(part.bytes, { updateMetadata: false });
      } catch {
        throw new BundleBuildError(
          `${part.label} (${part.fileName}) could not be opened as a PDF. It may be password-protected; save it again as an ordinary PDF and upload that.`,
        );
      }
      if (pdf.getPageCount() === 0) throw new BundleBuildError(`${part.label} (${part.fileName}) has no pages.`);
      loaded.push({ part, pdf, pageCount: pdf.getPageCount() });
    } else if (part.mimeType === 'image/png' || part.mimeType === 'image/jpeg' || part.mimeType === 'text/plain') {
      loaded.push({ part, pageCount: 0 });
    } else {
      throw new BundleBuildError(`${part.label} (${part.fileName}) is not a PDF, image or text file. Save it as a PDF first.`);
    }
  }

  // 2. Cover and index placeholders (the index is filled once page numbers are known).
  const cover = doc.addPage(A4);
  const indexPageCount = Math.max(1, Math.ceil(parts.length / INDEX_ROWS_PER_PAGE));
  const indexPages = Array.from({ length: indexPageCount }, () => doc.addPage(A4));

  // 3. Exhibits and certificates.
  const ranges: BuiltBundle['ranges'] = [];
  const stamps = new Map<PDFPage, string>();
  const certificateDone = new Set<string>();
  for (const { part, pdf } of loaded) {
    const from = doc.getPageCount() + 1;
    if (pdf) {
      const copied = await doc.copyPages(pdf, pdf.getPageIndices());
      for (const p of copied) {
        doc.addPage(p);
        stamps.set(p, `Exhibit ${part.label}`);
      }
    } else if (part.mimeType === 'text/plain') {
      for (const p of textPages(doc, part.bytes.toString('utf8'), mono, bold, 9.5)) stamps.set(p, `Exhibit ${part.label}`);
    } else {
      let image;
      try {
        image = part.mimeType === 'image/png' ? await doc.embedPng(part.bytes) : await doc.embedJpg(part.bytes);
      } catch {
        throw new BundleBuildError(`${part.label} (${part.fileName}) could not be read as an image.`);
      }
      const p = doc.addPage(A4);
      const maxW = A4[0] - MARGIN * 2;
      const maxH = A4[1] - MARGIN * 2 - 30;
      const scale = Math.min(maxW / image.width, maxH / image.height, 1);
      const w = image.width * scale;
      const h = image.height * scale;
      p.drawImage(image, { x: (A4[0] - w) / 2, y: (A4[1] - h) / 2 - 10, width: w, height: h });
      stamps.set(p, `Exhibit ${part.label}`);
    }
    const to = doc.getPageCount();
    let certificatePages: [number, number] | null = null;
    if (part.certificate && !certificateDone.has(part.certificate.id)) {
      certificateDone.add(part.certificate.id);
      const cFrom = doc.getPageCount() + 1;
      for (const p of textPages(doc, part.certificate.text, font, bold)) stamps.set(p, `s.84 certificate for ${part.label}`);
      certificatePages = [cFrom, doc.getPageCount()];
    }
    ranges.push({ label: part.label, pageFrom: from, pageTo: to, certificatePages });
  }

  // 4. Integrity schedule.
  const schedule = [
    'Each exhibit below is reproduced from the original preserved in the firm\'s LegalOS Matter Vault.',
    'The SHA-256 fingerprint identifies the exact file; any change to the file changes its fingerprint.',
    '',
    ...parts.flatMap((p) => [
      `${p.label}  ${p.fileName}`,
      `    SHA-256 ${p.sha256}`,
      ...(p.certificate ? [`    s.84 certificate SHA-256 ${p.certificate.sha256}`] : []),
      '',
    ]),
  ].join('\n');
  const scheduleFrom = doc.getPageCount() + 1;
  for (const p of textPages(doc, schedule, font, bold, 9.5, 'Integrity schedule')) stamps.set(p, 'Integrity schedule');
  const total = doc.getPageCount();

  // 5. Cover sheet.
  {
    let y = A4[1] - 140;
    const centre = (text: string, size: number, f: PDFFont) => {
      for (const line of wrap(text, f, size, A4[0] - MARGIN * 2)) {
        cover.drawText(line, { x: (A4[0] - f.widthOfTextAtSize(line, size)) / 2, y, size, font: f });
        y -= size * 1.5;
      }
    };
    if (meta.courtName) centre(meta.courtName.toUpperCase(), 14, bold);
    if (meta.suitNumber) centre(`SUIT NO: ${meta.suitNumber}`, 12, font);
    y -= 30;
    if (meta.parties) centre(meta.parties, 12, font);
    y -= 40;
    centre(meta.title.toUpperCase(), 16, bold);
    y -= 40;
    centre(`${parts.length} document${parts.length === 1 ? '' : 's'} · ${total} pages`, 11, font);
    y = 170;
    if (meta.filedBy) centre(`Filed by: ${meta.filedBy}`, 11, font);
    centre(meta.firmName, 11, bold);
    centre(`Dated ${longDate(meta.dated)}`, 11, font);
  }

  // 6. Index.
  indexPages.forEach((page, i) => {
    let y = A4[1] - MARGIN - 20;
    page.drawText(i === 0 ? 'INDEX' : 'INDEX (continued)', { x: MARGIN, y, size: 13, font: bold });
    y -= 28;
    const cols = { no: MARGIN, desc: MARGIN + 60, date: A4[0] - MARGIN - 150, pages: A4[0] - MARGIN - 60 };
    page.drawText('Exhibit', { x: cols.no, y, size: 9.5, font: bold });
    page.drawText('Description', { x: cols.desc, y, size: 9.5, font: bold });
    page.drawText('Date', { x: cols.date, y, size: 9.5, font: bold });
    page.drawText('Pages', { x: cols.pages, y, size: 9.5, font: bold });
    y -= 6;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: A4[0] - MARGIN, y }, thickness: 0.5 });
    y -= 16;
    const rows = parts.slice(i * INDEX_ROWS_PER_PAGE, (i + 1) * INDEX_ROWS_PER_PAGE);
    rows.forEach((p, j) => {
      const r = ranges[i * INDEX_ROWS_PER_PAGE + j]!;
      page.drawText(safe(p.label), { x: cols.no, y, size: 9.5, font });
      page.drawText(truncate(p.description, font, 9.5, cols.date - cols.desc - 10), { x: cols.desc, y, size: 9.5, font });
      if (p.documentDate) page.drawText(safe(longDate(p.documentDate)), { x: cols.date, y, size: 9.5, font });
      const pages = r.pageFrom === r.pageTo ? `${r.pageFrom}` : `${r.pageFrom}-${r.pageTo}`;
      page.drawText(pages, { x: cols.pages, y, size: 9.5, font });
      y -= 20;
    });
    if (i === indexPages.length - 1) {
      const certs = ranges.filter((r) => r.certificatePages);
      if (certs.length) {
        y -= 10;
        for (const r of certs) {
          page.drawText(safe(`s.84 certificate for ${r.label}: page ${r.certificatePages![0]}`), { x: MARGIN, y, size: 9, font });
          y -= 14;
        }
      }
      page.drawText(`Integrity schedule: page ${scheduleFrom}`, { x: MARGIN, y: y - 6, size: 9, font });
    }
  });

  // 7. Stamps: label top right, page number bottom centre, DRAFT across drafts.
  doc.getPages().forEach((page, i) => {
    const { width, height } = page.getSize();
    const label = stamps.get(page);
    if (label) {
      const text = safe(label);
      const w = bold.widthOfTextAtSize(text, 9) + 12;
      page.drawRectangle({ x: width - w - 20, y: height - 34, width: w, height: 18, color: rgb(1, 1, 1), borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
      page.drawText(text, { x: width - w - 14, y: height - 28, size: 9, font: bold });
    }
    if (i > 0) {
      const n = `Page ${i + 1} of ${total}`;
      const w = font.widthOfTextAtSize(n, 9) + 10;
      page.drawRectangle({ x: (width - w) / 2, y: 14, width: w, height: 15, color: rgb(1, 1, 1) });
      page.drawText(n, { x: (width - w) / 2 + 5, y: 18, size: 9, font });
    }
    if (meta.draft) {
      page.drawText('DRAFT', {
        x: width * 0.22,
        y: height * 0.35,
        size: 96,
        font: bold,
        color: rgb(0.85, 0.2, 0.2),
        opacity: 0.18,
        rotate: degrees(40),
      });
    }
  });

  const bytes = Buffer.from(await doc.save({ useObjectStreams: true }));
  return { bytes, totalPages: total, ranges };
}
