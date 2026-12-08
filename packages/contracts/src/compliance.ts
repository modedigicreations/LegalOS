import { z } from 'zod';

/**
 * Compliance: conflict checks before taking on work, client due diligence,
 * and cash receipts over the legal cash limits.
 */

// ---------------------------------------------------------------------------
// Name matching
// ---------------------------------------------------------------------------

/** Words that say what kind of body it is rather than who it is. */
const NOISE = new Set([
  'ltd', 'limited', 'plc', 'llc', 'inc', 'co', 'company', 'nig', 'nigeria', 'the', 'and', 'of', 'enterprises', 'enterprise',
  'ventures', 'global', 'intl', 'international', 'services', 'holdings', 'group', 'mr', 'mrs', 'miss', 'ms', 'dr', 'chief',
  'alhaji', 'alhaja', 'engr', 'prof', 'hon', 'barr', 'esq', 'san', 'otunba', 'sir', 'lady', 'gte', 'rc', 'bn', 'it',
]);

export function nameTokens(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length > 1 && !NOISE.has(t));
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Same word, allowing one slip in longer words (Adeyemi / Adeyemmi, Okoro / Okorro). */
const sameToken = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 5 && levenshtein(a, b) <= 1);

function trigrams(s: string): Set<string> {
  const p = `  ${s} `;
  const out = new Set<string>();
  for (let i = 0; i < p.length - 2; i += 1) out.add(p.slice(i, i + 3));
  return out;
}

export type MatchStrength = 'EXACT' | 'STRONG' | 'POSSIBLE';

/**
 * How closely a name on file matches a searched name, or null for no match.
 * EXACT: the same once titles and "Ltd" etc. are set aside. STRONG: every word
 * of the shorter name appears in the other, or the spelling is very close.
 * POSSIBLE: they share a distinctive word (often a surname) or look alike.
 */
export function matchName(searched: string, onFile: string): MatchStrength | null {
  const a = nameTokens(searched);
  const b = nameTokens(onFile);
  if (!a.length || !b.length) return null;
  if (a.join(' ') === b.join(' ') || [...a].sort().join(' ') === [...b].sort().join(' ')) return 'EXACT';
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const shared = short.filter((t) => long.some((u) => sameToken(t, u))).length;
  const ta = trigrams(a.join(' '));
  const tb = trigrams(b.join(' '));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const dice = (2 * inter) / (ta.size + tb.size);
  if ((shared === short.length && short.length >= 2) || dice >= 0.8) return 'STRONG';
  if ((shared >= 1 && short.some((t) => t.length >= 4 && long.some((u) => sameToken(t, u)))) || dice >= 0.6) return 'POSSIBLE';
  return null;
}

// ---------------------------------------------------------------------------
// Conflict checks
// ---------------------------------------------------------------------------

export const CONFLICT_SIDES = ['CLIENT', 'OTHER_SIDE', 'RELATED'] as const;
export type ConflictSide = (typeof CONFLICT_SIDES)[number];
export const CONFLICT_SIDE_LABELS: Record<ConflictSide, string> = {
  CLIENT: 'Our proposed client',
  OTHER_SIDE: 'Other side',
  RELATED: 'Related person or company',
};

/** Where a name was found, and whether that puts them with us or against us. */
export const CONFLICT_SOURCES = {
  PARTY_CLIENT: { label: 'Client on a matter', with: 'US' },
  PARTY_OTHER: { label: 'Party on a matter', with: 'NEUTRAL' },
  PARTY_COUNTERPARTY: { label: 'Counterparty on a matter', with: 'AGAINST' },
  COURT_OTHER_SIDE: { label: 'Other side in a court case', with: 'AGAINST' },
  CONTRACT_COUNTERPARTY: { label: 'Counterparty to a contract we handle', with: 'AGAINST' },
  CAC_ENTITY: { label: 'Company we act for (CAC)', with: 'US' },
  CAC_PERSON: { label: 'Director, shareholder or officer of a company we act for', with: 'US' },
  FEE_NOTE_BILLED: { label: 'Billed on a fee note', with: 'US' },
  CLIENT_MONEY: { label: 'Paid or received client money', with: 'NEUTRAL' },
  DECLINED_ENQUIRY: { label: 'Named in an enquiry we declined', with: 'NEUTRAL' },
} as const;
export type ConflictSource = keyof typeof CONFLICT_SOURCES;

/** A hit is adverse when the searched side is against someone we act or acted for, or for someone we were against. */
export function isAdverse(side: ConflictSide, source: ConflictSource): boolean {
  const w = CONFLICT_SOURCES[source].with;
  return (side === 'OTHER_SIDE' && w === 'US') || (side === 'CLIENT' && w === 'AGAINST');
}

export const RunConflictCheckSchema = z.object({
  description: z.string().trim().min(3).max(300),
  matterId: z.string().uuid().optional(),
  names: z
    .array(z.object({ name: z.string().trim().min(2).max(200), side: z.enum(CONFLICT_SIDES) }))
    .min(1)
    .max(20),
});
export type RunConflictCheckInput = z.infer<typeof RunConflictCheckSchema>;

export const CONFLICT_DECISIONS = ['CLEAR', 'WAIVED', 'DECLINED'] as const;
export const CONFLICT_DECISION_LABELS: Record<(typeof CONFLICT_DECISIONS)[number] | 'PENDING', string> = {
  PENDING: 'Awaiting decision',
  CLEAR: 'Clear: no conflict',
  WAIVED: 'Conflict waived with consent',
  DECLINED: 'Declined: conflict',
};

export const DecideConflictCheckSchema = z
  .object({
    decision: z.enum(CONFLICT_DECISIONS),
    note: z.string().trim().max(1000).optional(),
  })
  .refine((v) => v.decision === 'CLEAR' || (v.note ?? '').length >= 10, {
    message: 'Explain the decision (for a waiver, who consented and how)',
    path: ['note'],
  });

/** How long a cleared check can be used to open a matter. */
export const CONFLICT_CHECK_VALID_DAYS = 90;

// ---------------------------------------------------------------------------
// Client due diligence
// ---------------------------------------------------------------------------

export const CDD_ID_TYPES = ['NIN', 'PASSPORT', 'DRIVERS_LICENCE', 'VOTERS_CARD', 'CAC_CERTIFICATE', 'OTHER'] as const;
export const CDD_ID_TYPE_LABELS: Record<(typeof CDD_ID_TYPES)[number], string> = {
  NIN: 'National Identification Number (NIN)',
  PASSPORT: 'International passport',
  DRIVERS_LICENCE: "Driver's licence",
  VOTERS_CARD: "Voter's card",
  CAC_CERTIFICATE: 'CAC certificate of incorporation or registration',
  OTHER: 'Other',
};
export const CDD_RISKS = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type CddRisk = (typeof CDD_RISKS)[number];

export const RecordCddSchema = z
  .object({
    clientType: z.enum(['INDIVIDUAL', 'COMPANY']),
    idType: z.enum(CDD_ID_TYPES),
    /** Only the last 4 characters are kept; the document itself lives in Documents. */
    idNumberLast4: z.string().trim().regex(/^[A-Za-z0-9]{2,4}$/, 'Last 2 to 4 characters only'),
    idDocumentVersionId: z.string().uuid().optional(),
    verifiedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    risk: z.enum(CDD_RISKS),
    pep: z.boolean().default(false),
    pepNote: z.string().trim().max(500).optional(),
    sourceOfFunds: z.string().trim().max(500).optional(),
    beneficialOwners: z
      .array(z.object({ name: z.string().trim().min(2).max(200), percent: z.number().min(0).max(100) }))
      .max(20)
      .default([]),
    notes: z.string().trim().max(1000).optional(),
  })
  .refine((v) => !v.pep || v.risk === 'HIGH', { message: 'A politically exposed person is always high risk', path: ['risk'] })
  .refine((v) => !v.pep || (v.pepNote ?? '').length >= 5, { message: 'Say what public position they hold or held', path: ['pepNote'] })
  .refine((v) => v.risk !== 'HIGH' || (v.sourceOfFunds ?? '').length >= 5, {
    message: 'For a high-risk client, record where the money comes from',
    path: ['sourceOfFunds'],
  })
  .refine((v) => v.clientType !== 'COMPANY' || v.beneficialOwners.length > 0, {
    message: 'Name who owns or controls the company',
    path: ['beneficialOwners'],
  });
export type RecordCddInput = z.infer<typeof RecordCddSchema>;

// ---------------------------------------------------------------------------
// Firm settings
// ---------------------------------------------------------------------------

export const ComplianceSettingsSchema = z.object({
  requireConflictCheck: z.boolean(),
  /** In kobo. MLPPA 2022 s.2: ₦5,000,000 for individuals, ₦10,000,000 for companies. */
  cashLimitIndividualMinor: z.number().int().positive().max(100_000_000_000),
  cashLimitCompanyMinor: z.number().int().positive().max(100_000_000_000),
  cddReviewMonthsHigh: z.number().int().min(1).max(60),
  cddReviewMonthsStandard: z.number().int().min(1).max(120),
});
export type ComplianceSettings = z.infer<typeof ComplianceSettingsSchema>;
export const DEFAULT_COMPLIANCE_SETTINGS: ComplianceSettings = {
  requireConflictCheck: false,
  cashLimitIndividualMinor: 500_000_000,
  cashLimitCompanyMinor: 1_000_000_000,
  cddReviewMonthsHigh: 12,
  cddReviewMonthsStandard: 36,
};
export const CASH_LIMIT_BASIS =
  'Money Laundering (Prevention and Prohibition) Act 2022, s.2: cash payments above ₦5,000,000 (individuals) or ₦10,000,000 (companies) must go through a financial institution. Check against current rules.';

export const RECEIVED_AS = ['TRANSFER', 'CASH', 'CHEQUE', 'OTHER'] as const;
export type ReceivedAs = (typeof RECEIVED_AS)[number];
