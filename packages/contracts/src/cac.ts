import { z } from 'zod';

/**
 * CAC secretarial: the companies, business names and incorporated trustees a
 * firm looks after, their officers and members, and the filings each one owes
 * the Corporate Affairs Commission.
 *
 * Deadlines are set from the rules below. Statutory periods are labelled as
 * such; where CAC practice varies, the firm can change any due date.
 */

export const CAC_ENTITY_TYPES = ['PRIVATE_COMPANY', 'PUBLIC_COMPANY', 'GUARANTEE_COMPANY', 'BUSINESS_NAME', 'INCORPORATED_TRUSTEES'] as const;
export const CacEntityTypeSchema = z.enum(CAC_ENTITY_TYPES);
export type CacEntityType = z.infer<typeof CacEntityTypeSchema>;
export const CAC_ENTITY_TYPE_LABELS: Record<CacEntityType, string> = {
  PRIVATE_COMPANY: 'Private company (Ltd)',
  PUBLIC_COMPANY: 'Public company (Plc)',
  GUARANTEE_COMPANY: 'Company limited by guarantee',
  BUSINESS_NAME: 'Business name',
  INCORPORATED_TRUSTEES: 'Incorporated trustees',
};
export const CAC_NUMBER_PREFIX: Record<CacEntityType, string> = {
  PRIVATE_COMPANY: 'RC',
  PUBLIC_COMPANY: 'RC',
  GUARANTEE_COMPANY: 'RC',
  BUSINESS_NAME: 'BN',
  INCORPORATED_TRUSTEES: 'IT',
};
export const isCompany = (t: CacEntityType) => t === 'PRIVATE_COMPANY' || t === 'PUBLIC_COMPANY' || t === 'GUARANTEE_COMPANY';

export const CAC_PERSON_ROLES = ['DIRECTOR', 'SECRETARY', 'SHAREHOLDER', 'PSC', 'PROPRIETOR', 'PARTNER', 'TRUSTEE'] as const;
export const CacPersonRoleSchema = z.enum(CAC_PERSON_ROLES);
export type CacPersonRole = z.infer<typeof CacPersonRoleSchema>;
export const CAC_PERSON_ROLE_LABELS: Record<CacPersonRole, string> = {
  DIRECTOR: 'Director',
  SECRETARY: 'Company secretary',
  SHAREHOLDER: 'Shareholder',
  PSC: 'Person with significant control',
  PROPRIETOR: 'Proprietor',
  PARTNER: 'Partner',
  TRUSTEE: 'Trustee',
};
/** Which roles each kind of entity can have. */
export const CAC_ROLES_FOR: Record<CacEntityType, readonly CacPersonRole[]> = {
  PRIVATE_COMPANY: ['DIRECTOR', 'SECRETARY', 'SHAREHOLDER', 'PSC'],
  PUBLIC_COMPANY: ['DIRECTOR', 'SECRETARY', 'SHAREHOLDER', 'PSC'],
  GUARANTEE_COMPANY: ['DIRECTOR', 'SECRETARY', 'PSC'],
  BUSINESS_NAME: ['PROPRIETOR', 'PARTNER'],
  INCORPORATED_TRUSTEES: ['TRUSTEE'],
};

export const CAC_FILING_TYPES = [
  'ANNUAL_RETURN',
  'AGM',
  'CHANGE_OF_DIRECTORS',
  'CHANGE_OF_SECRETARY',
  'ALLOTMENT_OF_SHARES',
  'TRANSFER_OF_SHARES',
  'PSC_NOTICE',
  'REGISTERED_ADDRESS',
  'CHANGE_OF_PARTNERS',
  'CHANGE_OF_TRUSTEES',
  'OTHER',
] as const;
export const CacFilingTypeSchema = z.enum(CAC_FILING_TYPES);
export type CacFilingType = z.infer<typeof CacFilingTypeSchema>;
export const CAC_FILING_LABELS: Record<CacFilingType, string> = {
  ANNUAL_RETURN: 'Annual return',
  AGM: 'Annual general meeting',
  CHANGE_OF_DIRECTORS: 'Notice of change of directors',
  CHANGE_OF_SECRETARY: 'Notice of change of secretary',
  ALLOTMENT_OF_SHARES: 'Return of allotment of shares',
  TRANSFER_OF_SHARES: 'Notice of transfer of shares',
  PSC_NOTICE: 'Notice of persons with significant control',
  REGISTERED_ADDRESS: 'Notice of change of registered address',
  CHANGE_OF_PARTNERS: 'Notice of change of particulars (business name)',
  CHANGE_OF_TRUSTEES: 'Notice of change of trustees',
  OTHER: 'Other filing',
};

export const CacFilingStatusSchema = z.enum(['DUE', 'FILED', 'NOT_NEEDED']);
export type CacFilingStatus = z.infer<typeof CacFilingStatusSchema>;

/**
 * How long after an event the CAC must be told. These are the usual periods;
 * the screen says so, and each due date can be changed if the firm's reading
 * of the current rules differs.
 */
export const CAC_EVENT_DEADLINES: Partial<Record<CacFilingType, { days: number; basis: string }>> = {
  CHANGE_OF_DIRECTORS: { days: 14, basis: 'CAMA 2020: notify CAC within 14 days of the change' },
  CHANGE_OF_SECRETARY: { days: 14, basis: 'CAMA 2020: notify CAC within 14 days of the change' },
  ALLOTMENT_OF_SHARES: { days: 15, basis: 'CAMA 2020: file the return of allotment within 15 days' },
  TRANSFER_OF_SHARES: { days: 14, basis: 'Usual period: 14 days. Check against current CAC rules' },
  PSC_NOTICE: { days: 14, basis: 'Usual period: 14 days after the change. Check against current CAC rules' },
  REGISTERED_ADDRESS: { days: 14, basis: 'CAMA 2020: notify CAC within 14 days of the change' },
  CHANGE_OF_PARTNERS: { days: 14, basis: 'Usual period: 14 days. Check against current CAC rules' },
  CHANGE_OF_TRUSTEES: { days: 14, basis: 'Usual period: 14 days. Check against current CAC rules' },
};

export const ANNUAL_RETURN_BASIS =
  'A return every year (CAMA 2020). LegalOS sets the due date on the anniversary of registration; change it if the AGM or CAC sets another date.';
export const AGM_BASIS = 'CAMA 2020: first AGM within 18 months of incorporation, then at most 15 months apart';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31');

export const CreateCacEntitySchema = z
  .object({
    entityType: CacEntityTypeSchema,
    name: z.string().trim().min(2).max(200),
    registrationNumber: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^(RC|BN|IT)?\s?\d{1,9}$/, 'Like RC 1234567, BN 3456789 or IT 123456'),
    registeredOn: isoDate,
    registeredAddress: z.string().trim().min(5).max(300),
    agmExempt: z.boolean().default(false),
    lastAgmOn: isoDate.optional(),
    lastAnnualReturnYear: z.number().int().min(1960).max(2100).optional(),
    shareWithClient: z.boolean().default(true),
  })
  .transform((v) => ({ ...v, registrationNumber: v.registrationNumber.replace(/^(RC|BN|IT)\s?/, '') }));
export type CreateCacEntityInput = z.infer<typeof CreateCacEntitySchema>;

export const UpdateCacEntitySchema = z.object({
  registeredAddress: z.string().trim().min(5).max(300).optional(),
  addressChangedOn: isoDate.optional(),
  agmExempt: z.boolean().optional(),
  shareWithClient: z.boolean().optional(),
  status: z.enum(['ACTIVE', 'STRUCK_OFF', 'WOUND_UP']).optional(),
});

export const AddCacPersonSchema = z
  .object({
    role: CacPersonRoleSchema,
    fullName: z.string().trim().min(2).max(200),
    nationality: z.string().trim().max(80).optional(),
    address: z.string().trim().max(300).optional(),
    appointedOn: isoDate,
    sharesHeld: z.number().int().positive().optional(),
    shareClass: z.string().trim().max(60).optional(),
    controlNature: z.string().trim().max(300).optional(),
    controlPercent: z.number().min(0).max(100).optional(),
    notifyCac: z.boolean().default(true),
  })
  .refine((v) => v.role !== 'SHAREHOLDER' || !!v.sharesHeld, { message: 'How many shares?', path: ['sharesHeld'] })
  .refine((v) => v.role !== 'PSC' || !!v.controlNature, { message: 'Describe the control (e.g. holds 30% of shares)', path: ['controlNature'] });
export type AddCacPersonInput = z.infer<typeof AddCacPersonSchema>;

export const CeaseCacPersonSchema = z.object({
  ceasedOn: isoDate,
  reason: z.string().trim().min(3).max(300),
  notifyCac: z.boolean().default(true),
});

export const AddCacFilingSchema = z.object({
  filingType: CacFilingTypeSchema,
  title: z.string().trim().min(3).max(200).optional(),
  dueDate: isoDate,
  note: z.string().trim().max(500).optional(),
});

export const UpdateCacFilingSchema = z
  .object({
    status: CacFilingStatusSchema,
    filedOn: isoDate.optional(),
    cacReference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(500).optional(),
    evidenceDocumentVersionId: z.string().uuid().optional(),
    dueDate: isoDate.optional(),
  })
  .refine((v) => v.status !== 'FILED' || !!v.filedOn, { message: 'Enter the date it was filed', path: ['filedOn'] })
  .refine((v) => v.status !== 'NOT_NEEDED' || (v.note ?? '').length >= 5, { message: 'Say why it is not needed', path: ['note'] });

// ---------------------------------------------------------------------------
// Date rules
// ---------------------------------------------------------------------------

export function addDaysToIso(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function addMonthsToIso(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1, 12));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0, 12)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/** The registration anniversary in a given year (29 Feb falls back to 28 Feb). */
export function anniversaryIn(registeredOn: string, year: number): string {
  const [, m, d] = registeredOn.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(year, m, 0, 12)).getUTCDate();
  return `${year}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** The year of the first annual return: none is due in the year of registration. */
export function firstAnnualReturnYear(registeredOn: string): number {
  return Number(registeredOn.slice(0, 4)) + 1;
}

/** Next AGM deadline: 18 months from incorporation, then 15 months from the last AGM. */
export function nextAgmDue(registeredOn: string, lastAgmOn: string | null): string {
  return lastAgmOn ? addMonthsToIso(lastAgmOn, 15) : addMonthsToIso(registeredOn, 18);
}

export function formatCacNumber(type: CacEntityType, number: string): string {
  return `${CAC_NUMBER_PREFIX[type]} ${number}`;
}
