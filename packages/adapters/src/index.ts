import { chmod, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  DocumentCategory,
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

export class DeterministicZeroRetentionAiAnalyzer {
  public readonly providerName = 'legalos-zero-retention-analyzer-v1';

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

export interface DispatchedReminderRecord {
  id: string;
  channel: ReminderChannel;
  recipient: string;
  subject: string;
  dispatchedAtIso: string;
}

export class PluggableNotificationDispatcher {
  private readonly outbox: DispatchedReminderRecord[] = [];

  async sendObligationReminder(params: {
    channels: readonly ReminderChannel[];
    recipient: string;
    subject: string;
  }): Promise<DispatchedReminderRecord[]> {
    const sent: DispatchedReminderRecord[] = [];
    for (const channel of params.channels) {
      const record: DispatchedReminderRecord = {
        id: `${channel.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        channel,
        recipient: params.recipient,
        subject: params.subject,
        dispatchedAtIso: new Date().toISOString(),
      };
      this.outbox.push(record);
      sent.push(record);
    }
    return sent;
  }

  getOutboxSnapshot(): readonly DispatchedReminderRecord[] {
    return [...this.outbox];
  }
}
