import { z } from 'zod';

/**
 * Property completion tracker: the steps from accepted offer to a perfected,
 * registered title, in the order a Nigerian conveyance usually runs.
 */
export const COMPLETION_STEPS = [
  { code: 'OFFER_ACCEPTED', label: 'Offer accepted', clientLabel: 'Offer accepted', hint: 'Letter of offer or acceptance' },
  { code: 'SEARCHES_DONE', label: 'Searches and due diligence complete', clientLabel: 'Checks on the title completed', hint: 'Land Registry, survey, CAC and court searches' },
  { code: 'CONTRACT_SIGNED', label: 'Contract of sale signed', clientLabel: 'Contract signed', hint: '' },
  { code: 'PRICE_PAID', label: 'Purchase price paid in full', clientLabel: 'Purchase price paid', hint: '' },
  { code: 'DEED_EXECUTED', label: 'Deed of assignment executed', clientLabel: 'Deed signed by both sides', hint: 'The date the last party signed' },
  { code: 'DEED_STAMPED', label: 'Deed stamped', clientLabel: 'Deed stamped', hint: 'Stamp duty receipt or assessment number' },
  { code: 'CONSENT_APPLIED', label: "Governor's consent applied for", clientLabel: "Governor's consent applied for", hint: 'Lands Bureau file or acknowledgement number' },
  { code: 'CONSENT_GRANTED', label: "Governor's consent granted", clientLabel: "Governor's consent granted", hint: '' },
  { code: 'REGISTERED', label: 'Deed registered at the Land Registry', clientLabel: 'Deed registered', hint: 'Registration number, volume and page' },
  { code: 'POSSESSION', label: 'Possession handed over', clientLabel: 'Keys and possession handed over', hint: '' },
] as const;

export type CompletionStepCode = (typeof COMPLETION_STEPS)[number]['code'];
export const CompletionStepCodeSchema = z.enum(
  COMPLETION_STEPS.map((s) => s.code) as [CompletionStepCode, ...CompletionStepCode[]],
);
export const COMPLETION_STEP_LABELS = Object.fromEntries(COMPLETION_STEPS.map((s) => [s.code, s.label])) as Record<
  CompletionStepCode,
  string
>;

export const CompletionStepStatusSchema = z.enum(['PENDING', 'DONE', 'NOT_NEEDED']);
export type CompletionStepStatus = z.infer<typeof CompletionStepStatusSchema>;

/**
 * When one step is done, the next one gets a deadline. Only the stamping
 * window comes from statute; the rest are the firm's own targets and are
 * labelled that way wherever they are shown.
 */
export const COMPLETION_DEADLINES: ReadonlyArray<{
  after: CompletionStepCode;
  step: CompletionStepCode;
  days: number;
  title: string;
  basis: string;
  statutory: boolean;
}> = [
  {
    after: 'DEED_EXECUTED',
    step: 'DEED_STAMPED',
    days: 30,
    title: 'Stamp the deed of assignment',
    basis: 'Stamp Duties Act: stamp within 30 days of execution to avoid penalties',
    statutory: true,
  },
  {
    after: 'DEED_STAMPED',
    step: 'CONSENT_APPLIED',
    days: 30,
    title: "Apply for Governor's consent",
    basis: 'Firm target: apply within 30 days of stamping',
    statutory: false,
  },
  {
    after: 'CONSENT_GRANTED',
    step: 'REGISTERED',
    days: 30,
    title: 'Register the deed at the Land Registry',
    basis: 'Firm target: register within 30 days of consent',
    statutory: false,
  },
];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31');

export const RecordCompletionStepSchema = z
  .object({
    status: z.enum(['DONE', 'NOT_NEEDED', 'PENDING']),
    doneOn: isoDate.optional(),
    reference: z.string().trim().max(200).optional(),
    note: z.string().trim().max(1000).optional(),
    evidenceDocumentVersionId: z.string().uuid().optional(),
  })
  .refine((v) => v.status !== 'DONE' || !!v.doneOn, { message: 'Enter the date it was done', path: ['doneOn'] })
  .refine((v) => v.status !== 'NOT_NEEDED' || (v.note ?? '').length >= 5, {
    message: 'Say why this step is not needed',
    path: ['note'],
  });
export type RecordCompletionStepInput = z.infer<typeof RecordCompletionStepSchema>;

/** Portal parties who see the progress by default: the firm's client and, on a purchase, the buyer. */
export const DEFAULT_COMPLETION_ROLES = ['CLIENT', 'BUYER'] as const;
export const COMPLETION_ROLE_CHOICES = ['CLIENT', 'BUYER', 'SELLER'] as const;

export const CompletionSettingsSchema = z.object({
  shareWithClient: z.boolean(),
  targetCompletionDate: isoDate.nullable().optional(),
  visibleToPartyRoles: z
    .array(z.enum(COMPLETION_ROLE_CHOICES))
    .min(1, 'Choose who can see it')
    .transform((r) => [...new Set(r)])
    .default([...DEFAULT_COMPLETION_ROLES]),
});

/** The first step that is neither done nor marked not needed. */
export function currentCompletionStep(
  statuses: Partial<Record<CompletionStepCode, CompletionStepStatus>>,
): CompletionStepCode | null {
  for (const s of COMPLETION_STEPS) {
    const st = statuses[s.code] ?? 'PENDING';
    if (st === 'PENDING') return s.code;
  }
  return null;
}

/** Done steps as a share of the steps that apply. */
export function completionProgress(statuses: Partial<Record<CompletionStepCode, CompletionStepStatus>>): {
  done: number;
  applicable: number;
} {
  let done = 0;
  let applicable = 0;
  for (const s of COMPLETION_STEPS) {
    const st = statuses[s.code] ?? 'PENDING';
    if (st === 'NOT_NEEDED') continue;
    applicable += 1;
    if (st === 'DONE') done += 1;
  }
  return { done, applicable };
}

export function addDaysIso(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
