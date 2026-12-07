import { z } from 'zod';

// ============================================================================
// COURT DIARY & LITIGATION DEADLINES
//
// Dates here are calendar dates in Nigeria (YYYY-MM-DD, Africa/Lagos, no DST).
// The rule pack is a starting point, not legal advice: each rule carries its
// source, and only rules taken from statute are marked as such. Everything
// else must be confirmed (or corrected) by the firm before it is shown as
// confirmed. A firm's confirmed day count overrides the default.
// ============================================================================

export const CourtCodeSchema = z.enum(['LAGOS_HC', 'FHC', 'FCT_HC', 'STATE_HC', 'COA', 'SC', 'MAGISTRATE', 'OTHER']);
export type CourtCode = z.infer<typeof CourtCodeSchema>;

export const COURT_LABELS: Record<CourtCode, string> = {
  LAGOS_HC: 'High Court of Lagos State',
  FHC: 'Federal High Court',
  FCT_HC: 'High Court of the FCT',
  STATE_HC: 'State High Court (other)',
  COA: 'Court of Appeal',
  SC: 'Supreme Court',
  MAGISTRATE: "Magistrates' Court",
  OTHER: 'Other court or tribunal',
};

export const CourtSideSchema = z.enum(['CLAIMANT', 'DEFENDANT', 'APPELLANT', 'RESPONDENT', 'APPLICANT', 'PROSECUTION', 'ACCUSED', 'OTHER']);
export type CourtSide = z.infer<typeof CourtSideSchema>;

export const HearingPurposeSchema = z.enum([
  'MENTION',
  'PRE_TRIAL',
  'MOTION',
  'HEARING',
  'TRIAL',
  'CONTINUATION',
  'ADOPTION',
  'RULING',
  'JUDGMENT',
  'REPORT',
  'OTHER',
]);
export type HearingPurpose = z.infer<typeof HearingPurposeSchema>;

export const HEARING_PURPOSE_LABELS: Record<HearingPurpose, string> = {
  MENTION: 'Mention',
  PRE_TRIAL: 'Pre-trial / case management',
  MOTION: 'Motion',
  HEARING: 'Hearing',
  TRIAL: 'Trial',
  CONTINUATION: 'Continuation of trial',
  ADOPTION: 'Adoption of final addresses',
  RULING: 'Ruling',
  JUDGMENT: 'Judgment',
  REPORT: 'Report of settlement',
  OTHER: 'Other',
};

export const HearingOutcomeSchema = z.enum([
  'ADJOURNED',
  'HELD',
  'COURT_DID_NOT_SIT',
  'RULING_DELIVERED',
  'JUDGMENT_DELIVERED',
  'STRUCK_OUT',
  'SETTLED',
]);
export type HearingOutcome = z.infer<typeof HearingOutcomeSchema>;

export const HEARING_OUTCOME_LABELS: Record<HearingOutcome, string> = {
  ADJOURNED: 'Adjourned',
  HELD: 'Went ahead',
  COURT_DID_NOT_SIT: 'Court did not sit',
  RULING_DELIVERED: 'Ruling delivered',
  JUDGMENT_DELIVERED: 'Judgment delivered',
  STRUCK_OUT: 'Struck out',
  SETTLED: 'Settled / withdrawn',
};

/** Outcomes that end the case at this court. */
export const CONCLUDING_OUTCOMES: readonly HearingOutcome[] = ['JUDGMENT_DELIVERED', 'STRUCK_OUT', 'SETTLED'];

// ─── Rule pack ──────────────────────────────────────────────────────────────

export interface CourtRule {
  id: string;
  courts: CourtCode[];
  title: string;
  /** What starts the clock, in plain words. */
  startsFrom: string;
  amount: number;
  unit: 'DAYS' | 'MONTHS';
  source: string;
  /** STATUTE: taken from an Act. CHECK: the firm must confirm against the current rules. */
  basis: 'STATUTE' | 'CHECK';
  note?: string;
}

const SUPERIOR_TRIAL: CourtCode[] = ['LAGOS_HC', 'FHC', 'FCT_HC', 'STATE_HC'];

export const COURT_RULES: readonly CourtRule[] = [
  // Appeals: periods fixed by statute.
  {
    id: 'APPEAL_COA_FINAL',
    courts: [...SUPERIOR_TRIAL, 'OTHER'],
    title: 'Notice of appeal to the Court of Appeal (final decision)',
    startsFrom: 'Date of the judgment or final decision',
    amount: 3,
    unit: 'MONTHS',
    source: 'Court of Appeal Act, s. 24(2)(a)',
    basis: 'STATUTE',
  },
  {
    id: 'APPEAL_COA_INTERLOCUTORY',
    courts: [...SUPERIOR_TRIAL, 'OTHER'],
    title: 'Notice of appeal to the Court of Appeal (interlocutory decision)',
    startsFrom: 'Date of the ruling',
    amount: 14,
    unit: 'DAYS',
    source: 'Court of Appeal Act, s. 24(2)(a)',
    basis: 'STATUTE',
  },
  {
    id: 'APPEAL_SC_FINAL',
    courts: ['COA'],
    title: 'Notice of appeal to the Supreme Court (final decision)',
    startsFrom: 'Date of the judgment',
    amount: 3,
    unit: 'MONTHS',
    source: 'Supreme Court Act, s. 27(2)(a)',
    basis: 'STATUTE',
  },
  {
    id: 'APPEAL_SC_INTERLOCUTORY',
    courts: ['COA'],
    title: 'Notice of appeal to the Supreme Court (interlocutory decision)',
    startsFrom: 'Date of the ruling',
    amount: 14,
    unit: 'DAYS',
    source: 'Supreme Court Act, s. 27(2)(a)',
    basis: 'STATUTE',
  },
  // Lagos High Court.
  {
    id: 'LAGOS_DEFENCE',
    courts: ['LAGOS_HC'],
    title: 'Statement of defence and frontloaded documents',
    startsFrom: 'Service of the originating process',
    amount: 42,
    unit: 'DAYS',
    source: 'High Court of Lagos State (Civil Procedure) Rules 2019, Order 15 (see Order 17 r 18)',
    basis: 'CHECK',
  },
  {
    id: 'LAGOS_REPLY',
    courts: ['LAGOS_HC'],
    title: 'Reply to statement of defence',
    startsFrom: 'Service of the statement of defence',
    amount: 14,
    unit: 'DAYS',
    source: 'High Court of Lagos State (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  {
    id: 'LAGOS_FWA_FIRST',
    courts: ['LAGOS_HC'],
    title: 'Final written address (party filing first)',
    startsFrom: 'Close of evidence',
    amount: 21,
    unit: 'DAYS',
    source: 'High Court of Lagos State (Civil Procedure) Rules 2019, Order 35',
    basis: 'CHECK',
  },
  {
    id: 'LAGOS_FWA_SECOND',
    courts: ['LAGOS_HC'],
    title: 'Final written address (party filing second)',
    startsFrom: "Service of the other side's final written address",
    amount: 14,
    unit: 'DAYS',
    source: 'High Court of Lagos State (Civil Procedure) Rules 2019, Order 35',
    basis: 'CHECK',
  },
  {
    id: 'LAGOS_FWA_REPLY',
    courts: ['LAGOS_HC'],
    title: 'Reply on points of law',
    startsFrom: "Service of the other side's final written address",
    amount: 7,
    unit: 'DAYS',
    source: 'High Court of Lagos State (Civil Procedure) Rules 2019, Order 35',
    basis: 'CHECK',
  },
  // Federal High Court.
  {
    id: 'FHC_DEFENCE',
    courts: ['FHC'],
    title: 'Statement of defence',
    startsFrom: 'Service of the originating process',
    amount: 30,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  {
    id: 'FHC_OS_COUNTER',
    courts: ['FHC'],
    title: 'Counter-affidavit and written address to an originating summons',
    startsFrom: 'Service of the originating summons',
    amount: 30,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019, Order 13 r 49',
    basis: 'CHECK',
  },
  {
    id: 'FHC_REPLY',
    courts: ['FHC'],
    title: 'Reply to statement of defence',
    startsFrom: 'Service of the statement of defence',
    amount: 14,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  {
    id: 'FHC_FWA_FIRST',
    courts: ['FHC'],
    title: 'Final written address (party filing first)',
    startsFrom: 'Close of evidence',
    amount: 21,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  {
    id: 'FHC_FWA_SECOND',
    courts: ['FHC'],
    title: 'Final written address (party filing second)',
    startsFrom: "Service of the other side's final written address",
    amount: 21,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  {
    id: 'FHC_FWA_REPLY',
    courts: ['FHC'],
    title: 'Reply on points of law',
    startsFrom: "Service of the other side's final written address",
    amount: 7,
    unit: 'DAYS',
    source: 'Federal High Court (Civil Procedure) Rules 2019',
    basis: 'CHECK',
  },
  // Court of Appeal.
  {
    id: 'COA_RECORD',
    courts: ['COA'],
    title: 'Record of appeal compiled and transmitted by the lower court',
    startsFrom: 'Filing of the notice of appeal',
    amount: 60,
    unit: 'DAYS',
    source: 'Court of Appeal Rules 2021, Order 8',
    basis: 'CHECK',
    note: 'If the registry fails, the appellant may compile the record.',
  },
  {
    id: 'COA_APPELLANT_BRIEF',
    courts: ['COA'],
    title: "Appellant's brief",
    startsFrom: 'Service of the record of appeal',
    amount: 45,
    unit: 'DAYS',
    source: 'Court of Appeal Rules 2021, Order 19',
    basis: 'CHECK',
  },
  {
    id: 'COA_RESPONDENT_BRIEF',
    courts: ['COA'],
    title: "Respondent's brief",
    startsFrom: "Service of the appellant's brief",
    amount: 30,
    unit: 'DAYS',
    source: 'Court of Appeal Rules 2021, Order 19',
    basis: 'CHECK',
  },
  {
    id: 'COA_REPLY_BRIEF',
    courts: ['COA'],
    title: "Appellant's reply brief",
    startsFrom: "Service of the respondent's brief",
    amount: 14,
    unit: 'DAYS',
    source: 'Court of Appeal Rules 2021, Order 19',
    basis: 'CHECK',
  },
];

export const COURT_RULE_IDS = COURT_RULES.map((r) => r.id) as [string, ...string[]];

export function findCourtRule(id: string): CourtRule | undefined {
  return COURT_RULES.find((r) => r.id === id);
}

export function rulesForCourt(court: CourtCode): CourtRule[] {
  return COURT_RULES.filter((r) => r.courts.includes(court));
}

// ─── Calendar ───────────────────────────────────────────────────────────────

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), {
    message: 'Use a real date (YYYY-MM-DD).',
  });

const pad = (n: number) => String(n).padStart(2, '0');
const toIso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const fromIso = (s: string) => new Date(`${s}T00:00:00Z`);

export function addCalendarDays(iso: string, days: number): string {
  const d = fromIso(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toIso(d);
}

/** Same day N months later; clamps to the month's last day (31 Jan + 1 month = 28/29 Feb). */
export function addCalendarMonths(iso: string, months: number): string {
  const d = fromIso(iso);
  const day = d.getUTCDate();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return toIso(target);
}

/** Western Easter Sunday (Anonymous Gregorian algorithm). */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * Federal public holidays with fixed or computable dates. Eid and Maulud
 * dates are declared by the Federal Government each year; firms add them.
 */
export function fixedNigerianHolidays(year: number): { date: string; name: string }[] {
  const easter = easterSunday(year);
  return [
    { date: `${year}-01-01`, name: "New Year's Day" },
    { date: addCalendarDays(easter, -2), name: 'Good Friday' },
    { date: addCalendarDays(easter, 1), name: 'Easter Monday' },
    { date: `${year}-05-01`, name: "Workers' Day" },
    { date: `${year}-06-12`, name: 'Democracy Day' },
    { date: `${year}-10-01`, name: 'Independence Day' },
    { date: `${year}-12-25`, name: 'Christmas Day' },
    { date: `${year}-12-26`, name: 'Boxing Day' },
  ];
}

export interface NonWorkingDay {
  date: string;
  name: string;
  kind: 'HOLIDAY' | 'VACATION';
}

export interface CourtCalendar {
  /** Firm-declared holidays and court vacation days. */
  extra: NonWorkingDay[];
}

export function isWeekend(iso: string): boolean {
  const dow = fromIso(iso).getUTCDay();
  return dow === 0 || dow === 6;
}

/** Why a date is not a registry working day, or null when it is. */
export function closedReason(iso: string, cal: CourtCalendar): string | null {
  const dow = fromIso(iso).getUTCDay();
  if (dow === 6) return 'Saturday';
  if (dow === 0) return 'Sunday';
  const year = Number(iso.slice(0, 4));
  const fixed = fixedNigerianHolidays(year).find((h) => h.date === iso);
  if (fixed) return fixed.name;
  const extra = cal.extra.find((h) => h.date === iso && h.kind === 'HOLIDAY');
  if (extra) return extra.name;
  return null;
}

export interface DeadlineComputation {
  startDate: string;
  dueDate: string;
  /** Plain-English steps, shown next to the date. */
  explanation: string[];
  /** Set when the due date falls in a court vacation the firm entered. */
  vacationWarning: string | null;
}

/**
 * Counts a period the way the Interpretation Act does:
 * - the day the clock starts is not counted;
 * - for periods of 6 days or less, Saturdays, Sundays and holidays are not counted;
 * - if the last day falls on a day the registry is closed, the period runs to
 *   the next working day.
 */
export function computeCourtDeadline(
  startDate: string,
  amount: number,
  unit: 'DAYS' | 'MONTHS',
  cal: CourtCalendar = { extra: [] },
): DeadlineComputation {
  if (!Number.isInteger(amount) || amount < 1 || amount > 3650) throw new Error('Period must be a whole number from 1.');
  const explanation: string[] = [];
  let due: string;
  if (unit === 'MONTHS') {
    due = addCalendarMonths(startDate, amount);
    explanation.push(`${amount} month${amount === 1 ? '' : 's'} from ${startDate} is ${due}.`);
  } else if (amount <= 6) {
    let d = startDate;
    let counted = 0;
    const skipped: string[] = [];
    while (counted < amount) {
      d = addCalendarDays(d, 1);
      const why = closedReason(d, cal);
      if (why) skipped.push(`${d} (${why})`);
      else counted++;
    }
    due = d;
    explanation.push(`${amount} working day${amount === 1 ? '' : 's'} after ${startDate}, not counting the start day.`);
    if (skipped.length) explanation.push(`Not counted: ${skipped.join(', ')}.`);
  } else {
    due = addCalendarDays(startDate, amount);
    explanation.push(`${amount} days after ${startDate}, not counting the start day, is ${due}.`);
  }
  let why = closedReason(due, cal);
  while (why) {
    const next = addCalendarDays(due, 1);
    explanation.push(`${due} is a ${why === 'Saturday' || why === 'Sunday' ? why : `public holiday (${why})`}, so it moves to ${next}.`);
    due = next;
    why = closedReason(due, cal);
  }
  const vac = cal.extra.find((h) => h.kind === 'VACATION' && h.date === due);
  return {
    startDate,
    dueDate: due,
    explanation,
    vacationWarning: vac ? `${due} falls in the court vacation (${vac.name}). Check whether time runs in vacation for this step.` : null,
  };
}

// ─── API inputs ─────────────────────────────────────────────────────────────

const TimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour).');

export const CreateCourtCaseSchema = z.object({
  court: CourtCodeSchema,
  courtName: z.string().trim().min(3).max(200),
  division: z.string().trim().max(120).optional(),
  suitNumber: z.string().trim().min(2).max(80),
  judge: z.string().trim().max(160).optional(),
  courtroom: z.string().trim().max(80).optional(),
  ourSide: CourtSideSchema,
  otherSide: z.string().trim().max(300).optional(),
  firstHearing: z
    .object({
      date: IsoDateSchema,
      time: TimeSchema.optional(),
      purpose: HearingPurposeSchema,
      appearingUserId: z.string().uuid().optional(),
    })
    .optional(),
});
export type CreateCourtCaseInput = z.infer<typeof CreateCourtCaseSchema>;

export const UpdateCourtCaseSchema = z
  .object({
    courtName: z.string().trim().min(3).max(200).optional(),
    division: z.string().trim().max(120).optional(),
    suitNumber: z.string().trim().min(2).max(80).optional(),
    judge: z.string().trim().max(160).optional(),
    courtroom: z.string().trim().max(80).optional(),
    otherSide: z.string().trim().max(300).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to change.' });

export const ScheduleHearingSchema = z.object({
  date: IsoDateSchema,
  time: TimeSchema.optional(),
  purpose: HearingPurposeSchema,
  appearingUserId: z.string().uuid().optional(),
  shareWithClient: z.boolean().default(true),
});
export type ScheduleHearingInput = z.infer<typeof ScheduleHearingSchema>;

export const TriggeredDeadlineSchema = z.object({
  ruleId: z.enum(COURT_RULE_IDS),
  startDate: IsoDateSchema,
  responsibleUserId: z.string().uuid().optional(),
});

export const RecordHearingOutcomeSchema = z
  .object({
    outcome: HearingOutcomeSchema,
    /** Short internal note: what happened, who appeared. Never shown to clients. */
    counselNote: z.string().trim().max(2000).optional(),
    /** Plain-language line for the client portal. */
    clientSummary: z.string().trim().max(500).optional(),
    adjournmentReason: z.string().trim().max(300).optional(),
    nextHearing: ScheduleHearingSchema.omit({ shareWithClient: true }).optional(),
    deadlines: z.array(TriggeredDeadlineSchema).max(6).default([]),
    shareWithClient: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if ((v.outcome === 'ADJOURNED' || v.outcome === 'COURT_DID_NOT_SIT') && !v.nextHearing) {
      ctx.addIssue({ code: 'custom', path: ['nextHearing'], message: 'Enter the date the case was adjourned to.' });
    }
    if (CONCLUDING_OUTCOMES.includes(v.outcome) && v.nextHearing) {
      ctx.addIssue({ code: 'custom', path: ['nextHearing'], message: 'A concluded case has no next date here.' });
    }
  });
export type RecordHearingOutcomeInput = z.infer<typeof RecordHearingOutcomeSchema>;

export const CauseListQuerySchema = z.object({
  from: IsoDateSchema.optional(),
  to: IsoDateSchema.optional(),
  mine: z.enum(['true', 'false']).optional(),
});

export const ComputeDeadlineSchema = z.object({
  ruleId: z.enum(COURT_RULE_IDS).optional(),
  startDate: IsoDateSchema,
  amount: z.number().int().min(1).max(3650).optional(),
  unit: z.enum(['DAYS', 'MONTHS']).optional(),
});

export const ConfirmCourtRuleSchema = z.object({
  amount: z.number().int().min(1).max(3650),
  note: z.string().trim().max(500).optional(),
});

export const AddNonWorkingDaysSchema = z.object({
  kind: z.enum(['HOLIDAY', 'VACATION']),
  name: z.string().trim().min(3).max(120),
  from: IsoDateSchema,
  to: IsoDateSchema.optional(),
});
