import { z } from 'zod';

/**
 * Client updates: short messages from the firm to the people on a matter.
 * Every update is kept in the client's portal. It also goes by WhatsApp to
 * each person who has agreed to receive updates that way.
 */

export const CLIENT_UPDATE_KINDS = [
  'MANUAL',
  'COURT_DATE_SET',
  'COURT_DATE_VACATED',
  'COURT_OUTCOME',
  'FEE_NOTE_ISSUED',
  'FEE_NOTE_PAYMENT_RECEIVED',
  'COMPLETION_STEP',
  'CAC_FILED',
] as const;
export type ClientUpdateKind = (typeof CLIENT_UPDATE_KINDS)[number];
export const CLIENT_UPDATE_KIND_LABELS: Record<ClientUpdateKind, string> = {
  MANUAL: 'Message from the team',
  COURT_DATE_SET: 'Court date',
  COURT_DATE_VACATED: 'Court date cancelled',
  COURT_OUTCOME: 'Court outcome',
  FEE_NOTE_ISSUED: 'Fee note issued',
  FEE_NOTE_PAYMENT_RECEIVED: 'Payment received',
  COMPLETION_STEP: 'Property progress',
  CAC_FILED: 'CAC filing',
};

/** Roles that can be sent updates. The other side and regulators never are. */
export const UPDATE_AUDIENCE_ROLES = ['CLIENT', 'BUYER', 'SELLER', 'AGENT', 'SURVEYOR', 'EXTERNAL_COUNSEL'] as const;
export const DEFAULT_UPDATE_AUDIENCE = ['CLIENT'] as const;

export const DELIVERY_STATUSES = ['PENDING', 'SENDING', 'SENT', 'FAILED', 'NOT_CONFIGURED', 'CANCELLED'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Manual updates a matter can send in one Lagos day, to stop accidental floods. */
export const DAILY_MANUAL_UPDATE_LIMIT = 20;
export const UPDATE_MAX_LENGTH = 700;

/**
 * Takes a Nigerian number as people write it (0803 123 4567, 234803…, +234 803…)
 * or any international number with a leading +, and returns E.164, or null.
 */
export function normalizeWhatsappNumber(raw: string): string | null {
  const s = raw.replace(/[\s().-]/g, '');
  let out: string;
  if (/^\+[1-9]\d{7,14}$/.test(s)) out = s;
  else if (/^0[789][01]\d{8}$/.test(s)) out = `+234${s.slice(1)}`;
  else if (/^234[789][01]\d{8}$/.test(s)) out = `+${s}`;
  else return null;
  if (out.startsWith('+234') && !/^\+234[789][01]\d{8}$/.test(out)) return null;
  return out;
}

const Phone = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const n = normalizeWhatsappNumber(v);
    if (!n) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use a mobile number like 0803 123 4567 or +234 803 123 4567' });
      return z.NEVER;
    }
    return n;
  });

export const SendClientUpdateSchema = z.object({
  body: z.string().trim().min(10).max(UPDATE_MAX_LENGTH),
  audienceRoles: z.array(z.enum(UPDATE_AUDIENCE_ROLES)).min(1).max(6).default([...DEFAULT_UPDATE_AUDIENCE]),
});
export type SendClientUpdateInput = z.infer<typeof SendClientUpdateSchema>;

export const ClientUpdateSettingsSchema = z.object({
  autoUpdates: z.boolean(),
});

/** Staff record a party's agreement (or withdrawal). How they agreed must be noted. */
export const StaffWhatsappConsentSchema = z
  .object({
    optIn: z.boolean(),
    phone: Phone.optional(),
    consentNote: z.string().trim().max(300).optional(),
  })
  .refine((v) => !v.optIn || (v.consentNote ?? '').length >= 5, {
    message: 'Say how they agreed, e.g. "signed engagement letter 3 Dec" or "asked by phone on 5 Dec"',
    path: ['consentNote'],
  });

export const PortalWhatsappPreferenceSchema = z
  .object({
    optIn: z.boolean(),
    phone: Phone.optional(),
  })
  .refine((v) => !v.optIn || !!v.phone, { message: 'Enter your WhatsApp number', path: ['phone'] });

/** The text the person receives on WhatsApp. */
export function whatsappText(p: { firmName: string; reference: string; body: string; portalUrl: string }): string {
  return [
    `${p.firmName} (matter ${p.reference}):`,
    p.body,
    '',
    `Full details are in your client portal: ${p.portalUrl}`,
    'We will never ask you to pay into a new account by WhatsApp. If anyone does, call us first.',
    'To stop these messages, turn them off in your portal or tell your lawyer.',
  ].join('\n');
}
