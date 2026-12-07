import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  DocumentCategory,
  ProposedContractKeyTerms,
  ReminderChannel,
} from '@legalos/contracts';
import { sha256Hex, verifySha256Integrity } from '@legalos/crypto';

// ============================================================================
// 1. IMMUTABLE WORM VAULT & QUARANTINE STORAGE ADAPTER
// ============================================================================

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const ALLOWED_LEGAL_MIME_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'image/png',
  'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const BLOCKED_EXECUTABLE_PREFIXES = [
  Buffer.from([0x4d, 0x5a]), // MZ (Windows PE)
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF binary
  Buffer.from('#!/', 'utf8'), // Shell script
];

const PDF_MAGIC = Buffer.from('%PDF-', 'utf8');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP_DOCX_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export function validateSafeDocumentPayload(params: {
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  maxBytes?: number;
}): void {
  const maxBytes = params.maxBytes ?? 25 * 1024 * 1024;
  if (params.bytes.length === 0) {
    throw new Error('EMPTY_DOCUMENT_REJECTED: Uploaded file cannot be empty.');
  }
  if (params.bytes.length > maxBytes) {
    throw new Error(
      `PAYLOAD_TOO_LARGE: Document exceeds ${maxBytes} byte limit.`,
    );
  }
  if (
    /[/\\]/.test(params.fileName) ||
    params.fileName.includes('..') ||
    /[\x00-\x1f\x7f]/.test(params.fileName)
  ) {
    throw new Error(
      'UNSAFE_FILENAME_REJECTED: File name must not contain path separators, traversal sequences, or control characters.',
    );
  }
  if (!ALLOWED_LEGAL_MIME_TYPES.has(params.mimeType)) {
    throw new Error(
      `UNSUPPORTED_MIME_TYPE: ${params.mimeType} is blocked by Vault security policy (no HTML/SVG/active scripts permitted).`,
    );
  }
  const lowerName = params.fileName.toLowerCase();
  if (
    lowerName.endsWith('.exe') ||
    lowerName.endsWith('.sh') ||
    lowerName.endsWith('.bat') ||
    lowerName.endsWith('.cmd') ||
    lowerName.endsWith('.js') ||
    lowerName.endsWith('.mjs') ||
    lowerName.endsWith('.html') ||
    lowerName.endsWith('.htm') ||
    lowerName.endsWith('.svg')
  ) {
    throw new Error(
      'DANGEROUS_EXTENSION_BLOCKED: Active or executable file extensions are prohibited.',
    );
  }
  for (const sig of BLOCKED_EXECUTABLE_PREFIXES) {
    if (
      params.bytes.length >= sig.length &&
      params.bytes.subarray(0, sig.length).equals(sig)
    ) {
      throw new Error(
        'MALICIOUS_SIGNATURE_BLOCKED: Executable binary signature detected.',
      );
    }
  }

  // Block HTML/SVG/script polyglots disguised inside allowed MIME types
  const headSample = params.bytes
    .subarray(0, Math.min(params.bytes.length, 512))
    .toString('utf8')
    .toLowerCase();
  if (
    headSample.includes('<script') ||
    headSample.includes('<!doctype html') ||
    headSample.includes('<html') ||
    headSample.includes('<svg')
  ) {
    throw new Error(
      'ACTIVE_CONTENT_POLYGLOT_BLOCKED: Embedded HTML/SVG/script markup is prohibited.',
    );
  }

  // Positive magic-byte verification per declared binary MIME type
  if (
    params.mimeType === 'application/pdf' &&
    (params.bytes.length < PDF_MAGIC.length ||
      !params.bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC))
  ) {
    throw new Error(
      'MAGIC_BYTE_MISMATCH: Declared application/pdf payload lacks %PDF- header.',
    );
  }
  if (
    params.mimeType === 'image/png' &&
    (params.bytes.length < PNG_MAGIC.length ||
      !params.bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))
  ) {
    throw new Error(
      'MAGIC_BYTE_MISMATCH: Declared image/png payload lacks valid PNG header.',
    );
  }
  if (
    params.mimeType === 'image/jpeg' &&
    (params.bytes.length < JPEG_MAGIC.length ||
      !params.bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))
  ) {
    throw new Error(
      'MAGIC_BYTE_MISMATCH: Declared image/jpeg payload lacks valid JPEG header.',
    );
  }
  if (
    params.mimeType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' &&
    (params.bytes.length < ZIP_DOCX_MAGIC.length ||
      !params.bytes.subarray(0, ZIP_DOCX_MAGIC.length).equals(ZIP_DOCX_MAGIC))
  ) {
    throw new Error(
      'MAGIC_BYTE_MISMATCH: Declared DOCX payload lacks valid OOXML container header.',
    );
  }
}

export class LocalWormVaultStorage {
  private readonly vaultRoot: string;
  private readonly quarantineRoot: string;

  constructor(options: { vaultRoot: string; quarantineRoot: string }) {
    this.vaultRoot = path.resolve(options.vaultRoot);
    this.quarantineRoot = path.resolve(options.quarantineRoot);
  }

  private assertSafeSegment(label: string, value: string): void {
    if (!SAFE_SEGMENT_RE.test(value)) {
      throw new Error(`Unsafe storage segment for ${label}`);
    }
  }

  private resolveContainedPath(rootDir: string, relativeKey: string): string {
    const resolved = path.resolve(rootDir, relativeKey);
    if (!resolved.startsWith(rootDir + path.sep)) {
      throw new Error('PATH_TRAVERSAL_BLOCKED: Storage key escapes root.');
    }
    return resolved;
  }

  async writeImmutableOriginal(params: {
    tenantId: string;
    matterId: string;
    versionId: string;
    bytes: Buffer;
  }): Promise<{ wormStorageKey: string; sha256: string; byteSize: number }> {
    this.assertSafeSegment('tenantId', params.tenantId);
    this.assertSafeSegment('matterId', params.matterId);
    this.assertSafeSegment('versionId', params.versionId);

    const digest = sha256Hex(params.bytes);
    const wormStorageKey = `${params.tenantId}/${params.matterId}/originals/${params.versionId}-${digest}.worm`;
    const targetPath = this.resolveContainedPath(this.vaultRoot, wormStorageKey);

    await mkdir(path.dirname(targetPath), { recursive: true });
    // Exclusive write ('wx') ensures an existing WORM object can NEVER be overwritten
    const handle = await open(targetPath, 'wx', 0o444);
    try {
      await handle.writeFile(params.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(targetPath, 0o444);

    return {
      wormStorageKey,
      sha256: digest,
      byteSize: params.bytes.length,
    };
  }

  async readVerifiedOriginal(params: {
    wormStorageKey: string;
    expectedSha256: string;
  }): Promise<Buffer> {
    const targetPath = this.resolveContainedPath(
      this.vaultRoot,
      params.wormStorageKey,
    );
    const bytes = await readFile(targetPath);
    if (!verifySha256Integrity(bytes, params.expectedSha256)) {
      throw new Error(
        'CHAIN_OF_CUSTODY_INTEGRITY_ERROR: Stored WORM bytes failed SHA-256 verification.',
      );
    }
    return bytes;
  }

  async writeQuarantinedIntake(params: {
    tenantId: string;
    matterId: string;
    intakeId: string;
    bytes: Buffer;
  }): Promise<{ quarantineStorageKey: string; sha256: string; byteSize: number }> {
    this.assertSafeSegment('tenantId', params.tenantId);
    this.assertSafeSegment('matterId', params.matterId);
    this.assertSafeSegment('intakeId', params.intakeId);

    const digest = sha256Hex(params.bytes);
    const quarantineStorageKey = `${params.tenantId}/${params.matterId}/quarantine/${params.intakeId}-${digest}.qdrop`;
    const targetPath = this.resolveContainedPath(
      this.quarantineRoot,
      quarantineStorageKey,
    );

    await mkdir(path.dirname(targetPath), { recursive: true });
    const handle = await open(targetPath, 'wx', 0o444);
    try {
      await handle.writeFile(params.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(targetPath, 0o444);

    return {
      quarantineStorageKey,
      sha256: digest,
      byteSize: params.bytes.length,
    };
  }

  async readQuarantinedIntake(params: {
    quarantineStorageKey: string;
    expectedSha256: string;
  }): Promise<Buffer> {
    const targetPath = this.resolveContainedPath(
      this.quarantineRoot,
      params.quarantineStorageKey,
    );
    const bytes = await readFile(targetPath);
    if (!verifySha256Integrity(bytes, params.expectedSha256)) {
      throw new Error(
        'QUARANTINE_INTEGRITY_ERROR: Quarantined intake bytes failed SHA-256 verification.',
      );
    }
    return bytes;
  }
}

// ============================================================================
// 2. ZERO-RETENTION AI DOCUMENT INTELLIGENCE ADAPTER (QUARANTINED OUTPUT)
// ============================================================================

export interface CandidateAiObligation {
  title: string;
  dueDateIso: string;
  obligationType:
    | 'FILING'
    | 'RENEWAL'
    | 'PAYMENT_TERM'
    | 'DELIVERABLE'
    | 'CONSENT_EXPIRY'
    | 'HEARING_DATE';
  sourceQuote: string;
}

export interface QuarantinedAiProposal {
  providerName: string;
  zeroRetentionVerified: true;
  proposedClassification: DocumentCategory;
  proposedSummary: string;
  proposedParties: string[];
  proposedDates: string[];
  proposedReferenceNumbers: string[];
  proposedObligations: CandidateAiObligation[];
  confidenceScore: number;
  sourceCitations: Array<{ field: string; snippet: string }>;
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, sixty: 60,
  ninety: 90, eighteen: 18, twenty_four: 24, thirty_six: 36, forty_five: 45, hundred_twenty: 120,
};

function toNumber(word: string | undefined, digits: string | undefined): number | null {
  if (digits && /^\d+$/.test(digits)) return Number(digits);
  if (!word) return null;
  if (/^\d+$/.test(word)) return Number(word);
  const key = word.toLowerCase().replace(/[\s-]+/g, '_').replace(/_and_/g, '_');
  return NUMBER_WORDS[key] ?? null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** ISO, "1st January 2026", "January 1, 2026" or DD/MM/YYYY (Nigerian order). */
export function parseLegalDate(raw: string): string | null {
  const t = raw.trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})(?:st|nd|rd|th)?(?:\s+day\s+of)?\s+([A-Za-z]+),?\s+(\d{4})$/i);
  if (m) {
    const mi = MONTHS.indexOf(m[2]!.toLowerCase());
    if (mi >= 0) return `${m[3]}-${pad2(mi + 1)}-${pad2(Number(m[1]))}`;
  }
  m = t.match(/^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
  if (m) {
    const mi = MONTHS.indexOf(m[1]!.toLowerCase());
    if (mi >= 0) return `${m[3]}-${pad2(mi + 1)}-${pad2(Number(m[2]))}`;
  }
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m && Number(m[2]) <= 12) return `${m[3]}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
  return null;
}

/** Adds months then subtracts a day: a 12-month term from 2026-01-01 ends 2026-12-31. */
export function addTermToDate(isoDate: string, months: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  if (day > lastDay) {
    d.setUTCDate(lastDay); // e.g. 31 Jan + 1 month ends on the last day of February
  } else {
    d.setUTCDate(day - 1);
  }
  return d.toISOString().slice(0, 10);
}

const DATE_TOKEN =
  '(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}(?:st|nd|rd|th)?(?:\\s+day\\s+of)?\\s+[A-Za-z]+,?\\s+\\d{4}|[A-Za-z]+\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{1,2}\\/\\d{1,2}\\/\\d{4})';
const NUM_TOKEN = '([A-Za-z]+(?:[\\s-][A-Za-z]+)?|\\d+)\\s*(?:\\((\\d+)\\))?';

export function extractContractKeyTermsFromText(text: string): ProposedContractKeyTerms {
  const corpus = text.replace(/\s+/g, ' ');
  const citations: Array<{ field: string; excerpt: string }> = [];
  const cite = (field: string, m: RegExpMatchArray | null) => {
    if (m && m.index !== undefined) {
      citations.push({ field, excerpt: corpus.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20).trim() });
    }
  };

  const effM = corpus.match(new RegExp(`(?:effective|commencement|start)\\s+date[^0-9A-Za-z]{0,10}(?:shall be|is|of|:)?\\s*(?:the\\s+)?${DATE_TOKEN}`, 'i'))
    ?? corpus.match(new RegExp(`(?:commenc\\w*|effective)\\s+(?:on|from)\\s+(?:the\\s+)?${DATE_TOKEN}`, 'i'));
  const effectiveDate = effM ? parseLegalDate(effM[1]!) : null;
  if (effectiveDate) cite('effectiveDate', effM);

  const expM = corpus.match(new RegExp(`(?:expir\\w*|terminat\\w*|end)\\s+(?:date\\s+)?(?:on|is|shall be|:)?\\s*(?:the\\s+)?${DATE_TOKEN}`, 'i'));
  let expiryDate = expM ? parseLegalDate(expM[1]!) : null;
  if (expiryDate) cite('expiryDate', expM);

  const termM = corpus.match(new RegExp(`(?:term|period|duration)\\s+of\\s+${NUM_TOKEN}\\s*(year|month)s?`, 'i'));
  let termMonths: number | null = null;
  if (termM) {
    const n = toNumber(termM[1], termM[2]);
    if (n) {
      termMonths = /year/i.test(termM[3]!) ? n * 12 : n;
      cite('termMonths', termM);
    }
  }
  if (!expiryDate && effectiveDate && termMonths) expiryDate = addTermToDate(effectiveDate, termMonths);

  const autoM = corpus.match(/(automatically\s+(?:be\s+)?renew\w*|auto-?renew\w*|renew\w*\s+automatically|tacit(?:ly)?\s+renew\w*)/i);
  const autoRenews = autoM ? true : null;
  if (autoM) cite('autoRenews', autoM);

  const renM = corpus.match(new RegExp(`renew\\w*\\s+(?:automatically\\s+)?for\\s+(?:a\\s+|an\\s+)?(?:further|successive|additional)?\\s*(?:periods?|terms?)?\\s*(?:of\\s+)?${NUM_TOKEN}\\s*(year|month)s?`, 'i'));
  let renewalTermMonths: number | null = null;
  if (renM) {
    const n = toNumber(renM[1], renM[2]);
    if (n) {
      renewalTermMonths = /year/i.test(renM[3]!) ? n * 12 : n;
      cite('renewalTermMonths', renM);
    }
  }

  const noticeM = corpus.match(new RegExp(`${NUM_TOKEN}\\s*days'?\\s+(?:prior\\s+|advance\\s+)?(?:written\\s+)?notice`, 'i'))
    ?? corpus.match(new RegExp(`notice\\s+(?:period\\s+)?of\\s+(?:not\\s+less\\s+than\\s+)?${NUM_TOKEN}\\s*days`, 'i'));
  let noticePeriodDays: number | null = null;
  if (noticeM) {
    noticePeriodDays = toNumber(noticeM[1], noticeM[2]);
    if (noticePeriodDays !== null) cite('noticePeriodDays', noticeM);
  }

  const lawM = corpus.match(/governed\s+by\s+(?:and\s+construed\s+in\s+accordance\s+with\s+)?the\s+laws?\s+of\s+(?:the\s+)?([A-Z][A-Za-z ]{2,60}?)(?=[.,;]|\s+and\s|$)/);
  const governingLaw = lawM ? lawM[1]!.trim() : null;
  if (lawM) cite('governingLaw', lawM);

  let contractValueMinor: number | null = null;
  let currency: string | null = null;
  const valM = corpus.match(/(₦|NGN|N|US\$|USD|\$|£|GBP|€|EUR)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{2}))?/);
  if (valM) {
    const sym = valM[1]!;
    currency = /₦|NGN|^N$/.test(sym) ? 'NGN' : /£|GBP/.test(sym) ? 'GBP' : /€|EUR/.test(sym) ? 'EUR' : 'USD';
    contractValueMinor = Number(valM[2]!.replace(/,/g, '')) * 100 + Number(valM[3] ?? 0);
    cite('contractValueMinor', valM);
  }

  const parties: string[] = [];
  const betweenM = corpus.match(/\b[Bb](?:etween|ETWEEN)\s*:?\s*([A-Z][A-Za-z0-9&.,' -]{2,100}?)\s*(?:\([^)]*\)\s*)?,?\s+(?:and|AND)\s+([A-Z][A-Za-z0-9&.,' -]{2,100}?)\s*(?:\(|[.;]|$)/);
  if (betweenM) {
    for (const p of [betweenM[1], betweenM[2]]) {
      const name = p!.replace(/[,\s]+$/, '').trim();
      if (name && !parties.includes(name)) parties.push(name);
    }
    cite('parties', betweenM);
  }

  return {
    parties,
    effectiveDate,
    expiryDate,
    termMonths,
    autoRenews,
    renewalTermMonths,
    noticePeriodDays,
    governingLaw,
    contractValueMinor,
    currency,
    citations,
  };
}

export class DeterministicZeroRetentionAiAnalyzer {
  public readonly providerName = 'legalos-zero-retention-analyzer-v1';

  /**
   * Proposes key terms from contract text with deterministic pattern rules.
   * Output is a proposal only; LegalOS stores it for human review.
   */
  extractContractKeyTerms(text: string): ProposedContractKeyTerms {
    return extractContractKeyTermsFromText(text);
  }

  analyzeDocument(params: {
    title: string;
    fileName: string;
    extractedText: string;
  }): QuarantinedAiProposal {
    const corpus = `${params.title}\n${params.fileName}\n${params.extractedText}`;
    const lower = corpus.toLowerCase();

    let proposedClassification: DocumentCategory = 'OTHER';
    if (
      lower.includes('certificate of occupancy') ||
      lower.includes('c of o')
    ) {
      proposedClassification = 'CERTIFICATE_OF_OCCUPANCY';
    } else if (lower.includes('survey plan') || lower.includes('surveyor')) {
      proposedClassification = 'SURVEY_PLAN';
    } else if (
      lower.includes("governor's consent") ||
      lower.includes('government consent')
    ) {
      proposedClassification = 'GOVERNMENT_CONSENT';
    } else if (lower.includes('deed of assignment')) {
      proposedClassification = 'DEED_OF_ASSIGNMENT';
    } else if (lower.includes('contract of sale')) {
      proposedClassification = 'CONTRACT_OF_SALE';
    } else if (
      lower.includes('cac') ||
      lower.includes('annual return') ||
      lower.includes('corporate affairs')
    ) {
      proposedClassification = 'CAC_FILING';
    } else if (lower.includes('search report') || lower.includes('registry search')) {
      proposedClassification = 'SEARCH_REPORT';
    } else if (lower.includes('receipt') || lower.includes('tranche')) {
      proposedClassification = 'PAYMENT_RECEIPT';
    }

    // Extract reference numbers (RC numbers, C of O numbers, Survey Plan numbers, LRS refs)
    const refMatches = new Set<string>();
    const refPatterns = [
      /\bRC[-\s]?\d{4,10}\b/gi,
      /\bLRS\/[A-Z0-9/-]{4,24}\b/gi,
      /\bSURV\/[A-Z0-9/-]{4,24}\b/gi,
      /\bC[-\s]?OF[-\s]?O\/[A-Z0-9/-]{3,24}\b/gi,
      /\bVOL\s*\d+\s*PAGE\s*\d+\b/gi,
    ];
    for (const pattern of refPatterns) {
      const hits = corpus.match(pattern) ?? [];
      for (const hit of hits) refMatches.add(hit.trim());
    }

    // Extract ISO or DD/MM/YYYY dates
    const dateMatches = new Set<string>();
    const isoHits = corpus.match(/\b20\d{2}-\d{2}-\d{2}\b/g) ?? [];
    for (const d of isoHits) dateMatches.add(d);

    // Extract party names following Between / Vendor / Purchaser / Buyer / Seller / Client labels
    const partyMatches = new Set<string>();
    const partyRegex =
      /(?:Vendor|Seller|Assignor|Purchaser|Buyer|Assignee|Developer|Client|Party)\s*:\s*([^\n,;]{3,80})/gi;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = partyRegex.exec(corpus)) !== null) {
      if (pMatch[1]) partyMatches.add(pMatch[1].trim());
    }

    // Candidate obligations (always quarantined until a human checks every result)
    const proposedObligations: CandidateAiObligation[] = [];
    const citations: Array<{ field: string; snippet: string }> = [];

    if (lower.includes("governor's consent") || lower.includes('stamp duties')) {
      const targetDate =
        [...dateMatches][0] ??
        new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
      proposedObligations.push({
        title: "Perfect Governor's Consent & Stamp Duty Assessment within statutory window",
        dueDateIso: `${targetDate}T09:00:00.000Z`,
        obligationType: 'FILING',
        sourceQuote: corpus.slice(0, 180).trim(),
      });
      citations.push({
        field: 'proposedObligations[0]',
        snippet: corpus.slice(0, 180).trim(),
      });
    }

    if (lower.includes('annual return') || lower.includes('cac')) {
      const targetDate =
        [...dateMatches][0] ??
        new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
      proposedObligations.push({
        title: 'File Corporate Affairs Commission (CAC) Annual Return verification',
        dueDateIso: `${targetDate}T09:00:00.000Z`,
        obligationType: 'RENEWAL',
        sourceQuote: corpus.slice(0, 180).trim(),
      });
    }

    if (lower.includes('completion') || lower.includes('balance payment')) {
      const targetDate =
        [...dateMatches][0] ??
        new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
      proposedObligations.push({
        title: 'Completion Tranche Settlement & Original Title Handover',
        dueDateIso: `${targetDate}T12:00:00.000Z`,
        obligationType: 'PAYMENT_TERM',
        sourceQuote: corpus.slice(0, 180).trim(),
      });
    }

    citations.push({
      field: 'proposedClassification',
      snippet: params.title,
    });

    return {
      providerName: this.providerName,
      zeroRetentionVerified: true,
      proposedClassification,
      proposedSummary: `AI Draft Analysis (Requires Human Review): Classified "${params.title}" as ${proposedClassification} with ${refMatches.size} reference number(s), ${partyMatches.size} identified party/parties, and ${proposedObligations.length} candidate obligation(s).`,
      proposedParties: [...partyMatches],
      proposedDates: [...dateMatches],
      proposedReferenceNumbers: [...refMatches],
      proposedObligations,
      confidenceScore: 0.91,
      sourceCitations: citations,
    };
  }
}

// ============================================================================
// 3. PLUGGABLE MULTI-CHANNEL NOTIFICATION DISPATCHER (EMAIL / SMS / WHATSAPP)
// ============================================================================

export interface OutboundNotification {
  channel: ReminderChannel;
  /** Email address for EMAIL; E.164 phone for SMS / WHATSAPP. */
  to: string;
  subject: string;
  body: string;
  /** Stable per message; providers that support it use it to drop duplicates. */
  idempotencyKey: string;
  /** Values for an approved WhatsApp template's placeholders, where the channel uses templates. */
  templateData?: Record<string, string>;
}

export interface NotificationTransport {
  readonly name: string;
  send(message: OutboundNotification): Promise<{ providerMessageId: string }>;
}

export interface DispatchedReminderRecord {
  id: string;
  channel: ReminderChannel;
  recipient: string;
  subject: string;
  body: string;
  transport: string;
  dispatchedAtIso: string;
}

/**
 * Development / test transport: keeps messages in memory. `failNext(n)` makes
 * the next n sends throw, to exercise retry handling.
 */
export class InMemoryNotificationTransport implements NotificationTransport {
  readonly name = 'in-memory';
  readonly sent: OutboundNotification[] = [];
  private failures = 0;

  failNext(count: number): void {
    this.failures = count;
  }

  async send(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('SIMULATED_TRANSPORT_FAILURE');
    }
    this.sent.push(message);
    return { providerMessageId: `mem-${this.sent.length}-${message.idempotencyKey.slice(0, 12)}` };
  }
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Termii (Nigeria) for SMS and WhatsApp. https://developers.termii.com */
export class TermiiNotificationTransport implements NotificationTransport {
  readonly name: string;

  constructor(
    private readonly opts: {
      apiKey: string;
      senderId: string;
      channel: 'generic' | 'dnd' | 'whatsapp';
      baseUrl?: string;
      fetchImpl?: FetchLike;
    },
  ) {
    this.name = `termii-${opts.channel}`;
  }

  async send(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    const fetchImpl = this.opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const res = await fetchImpl(`${this.opts.baseUrl ?? 'https://api.ng.termii.com'}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.opts.apiKey,
        to: message.to.replace(/^\+/, ''),
        from: this.opts.senderId,
        sms: message.body.slice(0, 900),
        type: 'plain',
        channel: this.opts.channel,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`TERMII_HTTP_${res.status}`);
    }
    const json = (await res.json()) as { message_id?: string; code?: string; message?: string };
    if (!json.message_id) {
      throw new Error(`TERMII_REJECTED: ${String(json.message ?? json.code ?? 'no message_id')}`);
    }
    return { providerMessageId: String(json.message_id) };
  }
}

/**
 * WhatsApp through an approved Termii template. WhatsApp only lets a business
 * start a conversation with an approved template, so client updates use this
 * when TERMII_WHATSAPP_TEMPLATE_ID and TERMII_WHATSAPP_DEVICE_ID are set.
 * The template's placeholders are filled from templateData (firm, reference,
 * message, link); without it the whole body goes in "message".
 */
export class TermiiWhatsappTemplateTransport implements NotificationTransport {
  readonly name = 'termii-whatsapp-template';

  constructor(
    private readonly opts: { apiKey: string; deviceId: string; templateId: string; baseUrl?: string; fetchImpl?: FetchLike },
  ) {}

  async send(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    const fetchImpl = this.opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const data = message.templateData ?? { message: message.body.slice(0, 900) };
    const res = await fetchImpl(`${this.opts.baseUrl ?? 'https://api.ng.termii.com'}/api/send/template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.opts.apiKey,
        phone_number: message.to.replace(/^\+/, ''),
        device_id: this.opts.deviceId,
        template_id: this.opts.templateId,
        data,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`TERMII_HTTP_${res.status}`);
    }
    const json = (await res.json()) as { message_id?: string; code?: string; message?: string };
    if (!json.message_id) {
      throw new Error(`TERMII_REJECTED: ${String(json.message ?? json.code ?? 'no message_id')}`);
    }
    return { providerMessageId: String(json.message_id) };
  }
}

/**
 * Posts each message as signed JSON to an HTTPS endpoint (e.g. your mail
 * service or an automation hook). Header X-LegalOS-Signature is
 * hex HMAC-SHA256 of the raw body using the shared secret.
 */
export class SignedWebhookNotificationTransport implements NotificationTransport {
  readonly name = 'webhook';

  constructor(
    private readonly opts: { url: string; secret: string; fetchImpl?: FetchLike },
  ) {
    if (!/^https:\/\//.test(opts.url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(opts.url)) {
      throw new Error('Notification webhook URL must use HTTPS.');
    }
  }

  async send(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    const { createHmac } = await import('node:crypto');
    const body = JSON.stringify(message);
    const signature = createHmac('sha256', this.opts.secret).update(body).digest('hex');
    const fetchImpl = this.opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const res = await fetchImpl(this.opts.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-LegalOS-Signature': signature,
        'Idempotency-Key': message.idempotencyKey,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`WEBHOOK_HTTP_${res.status}`);
    return { providerMessageId: `webhook-${message.idempotencyKey}` };
  }
}

/**
 * Email through Resend (https://resend.com/docs/api-reference/emails/send-email).
 * The plain-text body is also rendered as simple, escaped HTML.
 * Env values pasted with surrounding quotes ("Name <a@b.c>") are unwrapped.
 */
export class ResendEmailTransport implements NotificationTransport {
  readonly name = 'resend';
  private readonly from: string;
  private readonly replyTo?: string;

  constructor(
    private readonly opts: { apiKey: string; from: string; replyTo?: string; baseUrl?: string; fetchImpl?: FetchLike },
  ) {
    this.from = unquote(opts.from);
    this.replyTo = opts.replyTo ? unquote(opts.replyTo) : undefined;
    if (!/^(?:[^<>@]+<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/.test(this.from)) {
      throw new Error('EMAIL_FROM must look like "LegalOS <noreply@your-domain>" or noreply@your-domain.');
    }
  }

  async send(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(message.to.trim())) throw new Error('RESEND_INVALID_RECIPIENT');
    const fetchImpl = this.opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    const res = await fetchImpl(`${(this.opts.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '')}/emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${unquote(this.opts.apiKey)}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': message.idempotencyKey.slice(0, 256),
      },
      body: JSON.stringify({
        from: this.from,
        to: [message.to.trim()],
        subject: message.subject,
        text: message.body,
        html: renderEmailHtml(message.subject, message.body),
        ...(this.replyTo ? { reply_to: this.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(`RESEND_HTTP_${res.status}${json.message ? `: ${json.message}` : ''}`);
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return { providerMessageId: json.id ? String(json.id) : `resend-${message.idempotencyKey.slice(0, 24)}` };
  }
}

function unquote(value: string): string {
  let v = value.trim();
  while (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Plain text to a minimal, email-client-safe HTML page. URLs on their own line become links. */
export function renderEmailHtml(subject: string, body: string): string {
  const paragraphs = body
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (/^https:\/\/\S+$/.test(p)) {
        const url = escapeHtml(p);
        return `<p style="margin:20px 0;"><a href="${url}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px;">Open link</a></p><p style="margin:0 0 14px;font-size:12px;color:#64748b;word-break:break-all;">${url}</p>`;
      }
      return `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#1e293b;">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`;
    })
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;"><tr><td style="background:#0f172a;color:#ffffff;padding:18px 24px;font-size:18px;font-weight:700;border-radius:12px 12px 0 0;">LegalOS</td></tr><tr><td style="padding:24px;"><h1 style="margin:0 0 16px;font-size:19px;color:#0f172a;">${escapeHtml(subject)}</h1>${paragraphs}</td></tr><tr><td style="padding:16px 24px 22px;font-size:12px;line-height:1.5;color:#94a3b8;border-top:1px solid #e2e8f0;">LegalOS: A product of MODE Digital Creations Limited. LegalOS staff will never ask for your password or authenticator code.</td></tr></table></td></tr></table></body></html>`;
}

/** Routes each message to the transport configured for its channel. */
export class PluggableNotificationDispatcher {
  private readonly log: DispatchedReminderRecord[] = [];
  private readonly transports: Record<ReminderChannel, NotificationTransport>;
  private readonly configured: ReadonlySet<ReminderChannel>;

  constructor(transports: Partial<Record<ReminderChannel, NotificationTransport>> = {}) {
    this.configured = new Set(Object.keys(transports) as ReminderChannel[]);
    const fallback = new InMemoryNotificationTransport();
    this.transports = {
      EMAIL: transports.EMAIL ?? fallback,
      SMS: transports.SMS ?? fallback,
      WHATSAPP: transports.WHATSAPP ?? fallback,
    };
  }

  /**
   * Builds transports from env: TERMII_API_KEY / TERMII_SENDER_ID for SMS and
   * WhatsApp (or an approved template with TERMII_WHATSAPP_TEMPLATE_ID and
   * TERMII_WHATSAPP_DEVICE_ID); RESEND_API_KEY / EMAIL_FROM (EMAIL_REPLY_TO optional) for email,
   * or NOTIFY_EMAIL_WEBHOOK_URL / _SECRET when Resend isn't set.
   */
  static fromEnv(env: Record<string, string | undefined>): PluggableNotificationDispatcher {
    const t: Partial<Record<ReminderChannel, NotificationTransport>> = {};
    if (env.TERMII_API_KEY && env.TERMII_SENDER_ID) {
      const base = env.TERMII_BASE_URL;
      t.SMS = new TermiiNotificationTransport({
        apiKey: env.TERMII_API_KEY,
        senderId: env.TERMII_SENDER_ID,
        channel: 'dnd',
        baseUrl: base,
      });
      t.WHATSAPP = new TermiiNotificationTransport({
        apiKey: env.TERMII_API_KEY,
        senderId: env.TERMII_WHATSAPP_SENDER_ID ?? env.TERMII_SENDER_ID,
        channel: 'whatsapp',
        baseUrl: base,
      });
    }
    if (env.TERMII_API_KEY && env.TERMII_WHATSAPP_TEMPLATE_ID?.trim() && env.TERMII_WHATSAPP_DEVICE_ID?.trim()) {
      t.WHATSAPP = new TermiiWhatsappTemplateTransport({
        apiKey: env.TERMII_API_KEY,
        deviceId: env.TERMII_WHATSAPP_DEVICE_ID.trim(),
        templateId: env.TERMII_WHATSAPP_TEMPLATE_ID.trim(),
        baseUrl: env.TERMII_BASE_URL,
      });
    }
    if (env.RESEND_API_KEY?.trim() && env.EMAIL_FROM?.trim()) {
      t.EMAIL = new ResendEmailTransport({
        apiKey: env.RESEND_API_KEY,
        from: env.EMAIL_FROM,
        replyTo: env.EMAIL_REPLY_TO?.trim() || undefined,
        baseUrl: env.RESEND_API_URL?.trim() || undefined,
      });
    } else if (env.NOTIFY_EMAIL_WEBHOOK_URL && env.NOTIFY_EMAIL_WEBHOOK_SECRET) {
      t.EMAIL = new SignedWebhookNotificationTransport({
        url: env.NOTIFY_EMAIL_WEBHOOK_URL,
        secret: env.NOTIFY_EMAIL_WEBHOOK_SECRET,
      });
    }
    return new PluggableNotificationDispatcher(t);
  }

  /** True when a real provider (not the in-memory fallback) handles this channel. */
  isConfigured(channel: ReminderChannel): boolean {
    return this.configured.has(channel);
  }

  transportFor(channel: ReminderChannel): NotificationTransport {
    return this.transports[channel];
  }

  async dispatch(message: OutboundNotification): Promise<{ providerMessageId: string }> {
    const transport = this.transports[message.channel];
    const result = await transport.send(message);
    this.log.push({
      id: result.providerMessageId,
      channel: message.channel,
      recipient: message.to,
      subject: message.subject,
      body: message.body,
      transport: transport.name,
      dispatchedAtIso: new Date().toISOString(),
    });
    if (this.log.length > 1000) this.log.splice(0, this.log.length - 1000);
    return result;
  }

  /** Recent dispatches from this process (diagnostics / tests). */
  getOutboxSnapshot(): readonly DispatchedReminderRecord[] {
    return [...this.log];
  }
}
