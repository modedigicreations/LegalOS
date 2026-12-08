import { z } from 'zod';

// ============================================================================
// 1. PRODUCT GUARDRAILS & CANONICAL CONSTANTS
// ============================================================================

export const LEGALOS_NON_RELIANCE_DISCLAIMER =
  'LegalOS tracks, organises and documents legal work. It does not certify title, give legal advice, or replace professional or company-secretarial judgement.';

export const TenantTypeSchema = z.enum(['LAW_FIRM', 'BUSINESS']);
export type TenantType = z.infer<typeof TenantTypeSchema>;

export const LegalModuleSchema = z.enum([
  'PROPERTY',
  'CONTRACTS',
  'COMPLIANCE',
  'LITIGATION',
]);
export type LegalModule = z.infer<typeof LegalModuleSchema>;

export const JurisdictionCodeSchema = z.enum([
  'NG',
  'GB',
  'KE',
  'ZA',
  'US',
  'GLOBAL',
]);
export type JurisdictionCode = z.infer<typeof JurisdictionCodeSchema>;

export const CurrencyCodeSchema = z.enum(['NGN', 'USD', 'GBP', 'EUR']);
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

// ============================================================================
// 2. ROLES, PERMISSIONS & HIGH-ASSURANCE STEP-UP POLICY
// ============================================================================

export const StaffRoleSchema = z.enum([
  'MANAGING_PARTNER',
  'PARTNER',
  'LAWYER',
  'PARALEGAL',
  'COMPLIANCE_OFFICER',
  'FINANCE',
]);
export type StaffRole = z.infer<typeof StaffRoleSchema>;

export const PartyRoleSchema = z.enum([
  'CLIENT',
  'BUYER',
  'SELLER',
  'AGENT',
  'SURVEYOR',
  'EXTERNAL_COUNSEL',
  'COUNTERPARTY',
  'REGULATOR',
]);
export type PartyRole = z.infer<typeof PartyRoleSchema>;

export const VisibilityScopeSchema = z.enum([
  'INTERNAL_ONLY',
  'ALL_PORTAL_PARTIES',
  'SELECTED_PARTY_ROLES',
]);
export type VisibilityScope = z.infer<typeof VisibilityScopeSchema>;

export const PermissionSchema = z.enum([
  'tenant:manage_modules',
  'tenant:manage_security',
  'matter:create',
  'matter:read',
  'matter:update',
  'matter:restrict',
  'ethical_wall:manage',
  'party:manage',
  'party_visibility:grant',
  'vault:upload',
  'vault:read',
  'ai:review_verify',
  'task:manage',
  'obligation:manage',
  'milestone:verify',
  'payment_stage:manage',
  'payment_stage:verify',
  'portal_intake:review',
  'audit:read',
  'audit:verify',
  'fee:record',
  'fee:read',
  'fee:manage',
  'contract_template:manage',
  'contract:approve',
  'court_rules:confirm',
  'client_money:read',
  'client_money:record',
  'client_money:approve',
  'client_money:reconcile',
  'conflict:search',
  'cdd:record',
  'compliance:manage',
]);
export type Permission = z.infer<typeof PermissionSchema>;

export const STAFF_ROLE_PERMISSIONS: Record<StaffRole, readonly Permission[]> = {
  MANAGING_PARTNER: PermissionSchema.options,
  PARTNER: [
    'matter:create',
    'matter:read',
    'matter:update',
    'matter:restrict',
    'ethical_wall:manage',
    'party:manage',
    'party_visibility:grant',
    'vault:upload',
    'vault:read',
    'ai:review_verify',
    'task:manage',
    'obligation:manage',
    'milestone:verify',
    'payment_stage:manage',
    'payment_stage:verify',
    'portal_intake:review',
    'audit:read',
    'audit:verify',
    'fee:record',
    'fee:read',
    'fee:manage',
    'contract_template:manage',
    'contract:approve',
    'court_rules:confirm',
    'client_money:read',
    'client_money:record',
    'client_money:approve',
    'client_money:reconcile',
    'conflict:search',
    'cdd:record',
    'compliance:manage',
  ],
  LAWYER: [
    'matter:create',
    'matter:read',
    'matter:update',
    'party:manage',
    'party_visibility:grant',
    'vault:upload',
    'vault:read',
    'ai:review_verify',
    'task:manage',
    'obligation:manage',
    'milestone:verify',
    'payment_stage:manage',
    'payment_stage:verify',
    'portal_intake:review',
    'audit:read',
    'fee:record',
    'fee:read',
    'contract_template:manage',
    'contract:approve',
    'client_money:read',
    'client_money:record',
    'conflict:search',
    'cdd:record',
  ],
  PARALEGAL: [
    'matter:read',
    'matter:update',
    'vault:upload',
    'vault:read',
    'task:manage',
    'obligation:manage',
    'fee:record',
    'client_money:read',
    'client_money:record',
    'conflict:search',
    'cdd:record',
  ],
  COMPLIANCE_OFFICER: [
    'matter:create',
    'matter:read',
    'matter:update',
    'vault:upload',
    'vault:read',
    'ai:review_verify',
    'task:manage',
    'obligation:manage',
    'milestone:verify',
    'audit:read',
    'audit:verify',
    'fee:record',
    'client_money:read',
    'conflict:search',
    'cdd:record',
    'compliance:manage',
  ],
  FINANCE: [
    'matter:read',
    'vault:read',
    'payment_stage:manage',
    'payment_stage:verify',
    'audit:read',
    'fee:read',
    'fee:manage',
    'client_money:read',
    'client_money:record',
    'client_money:reconcile',
  ],
};

export const STEP_UP_MFA_PERMISSIONS = new Set<Permission>([
  'ai:review_verify',
  'milestone:verify',
  'payment_stage:verify',
  'ethical_wall:manage',
  'party_visibility:grant',
  'tenant:manage_security',
  'client_money:approve',
]);

export function hasStaffPermission(role: StaffRole, perm: Permission): boolean {
  return STAFF_ROLE_PERMISSIONS[role].includes(perm);
}

export function requiresMfaStepUp(perm: Permission): boolean {
  return STEP_UP_MFA_PERMISSIONS.has(perm);
}

export function canExternalPartyViewItem(params: {
  visibilityScope: VisibilityScope;
  allowedPartyRoles: readonly PartyRole[];
  viewerPartyRole: PartyRole;
}): boolean {
  if (params.visibilityScope === 'INTERNAL_ONLY') {
    return false;
  }
  if (params.visibilityScope === 'ALL_PORTAL_PARTIES') {
    return true;
  }
  return params.allowedPartyRoles.includes(params.viewerPartyRole);
}

// ============================================================================
// 3. STATE MACHINES: AI HUMAN REVIEW, MILESTONES & PAYMENT STAGING
// ============================================================================

export const MatterStatusSchema = z.enum([
  'INTAKE',
  'ACTIVE',
  'ON_HOLD',
  'COMPLETED',
  'ARCHIVED',
]);
export type MatterStatus = z.infer<typeof MatterStatusSchema>;

export const DocumentCategorySchema = z.enum([
  'TITLE_DEED',
  'CERTIFICATE_OF_OCCUPANCY',
  'SURVEY_PLAN',
  'SEARCH_REPORT',
  'GOVERNMENT_CONSENT',
  'CONTRACT_OF_SALE',
  'DEED_OF_ASSIGNMENT',
  'CAC_FILING',
  'PAYMENT_RECEIPT',
  'CORRESPONDENCE',
  'IDENTITY_KYC',
  'COURT_PROCESS',
  'COMMERCIAL_CONTRACT',
  'OTHER',
]);
export type DocumentCategory = z.infer<typeof DocumentCategorySchema>;

export const AiReviewStatusSchema = z.enum([
  'PENDING_REVIEW',
  'VERIFIED',
  'EDITED_AND_VERIFIED',
  'REJECTED',
]);
export type AiReviewStatus = z.infer<typeof AiReviewStatusSchema>;

/**
 * Guardrail: AI extractions MUST NEVER be relied upon, trigger external
 * obligations/reminders, or surface on the Client Portal until verified by a human.
 */
export function isAiExtractionHumanVerified(status: AiReviewStatus): boolean {
  return status === 'VERIFIED' || status === 'EDITED_AND_VERIFIED';
}

export const DueDiligenceCategorySchema = z.enum([
  'TITLE_VERIFICATION',
  'OFFICIAL_SEARCH',
  'SURVEY_CHARTING',
  'GOVERNMENT_CONSENT',
  'CORPORATE_DUE_DILIGENCE',
  'EXECUTION_AND_PERFECTION',
]);
export type DueDiligenceCategory = z.infer<typeof DueDiligenceCategorySchema>;

export const DueDiligenceStatusSchema = z.enum([
  'PENDING',
  'IN_PROGRESS',
  'ISSUE_FLAGGED',
  'VERIFIED',
  'WAIVED',
]);
export type DueDiligenceStatus = z.infer<typeof DueDiligenceStatusSchema>;

export const MilestoneStatusSchema = z.enum([
  'PENDING',
  'IN_PROGRESS',
  'VERIFIED',
]);
export type MilestoneStatus = z.infer<typeof MilestoneStatusSchema>;

export const PaymentStageStatusSchema = z.enum([
  'LOCKED_PENDING_MILESTONES',
  'READY_FOR_PAYMENT',
  'PROOF_SUBMITTED',
  'LAWYER_VERIFIED',
]);
export type PaymentStageStatus = z.infer<typeof PaymentStageStatusSchema>;

export function computePaymentStageGate(params: {
  currentStatus: PaymentStageStatus;
  prerequisiteMilestones: ReadonlyArray<{
    id: string;
    status: MilestoneStatus;
    evidenceDocumentVersionId?: string | null;
  }>;
}): {
  unlocked: boolean;
  effectiveStatus: PaymentStageStatus;
  blockingMilestoneIds: string[];
} {
  const blocking = params.prerequisiteMilestones
    .filter((m) => m.status !== 'VERIFIED')
    .map((m) => m.id);

  if (blocking.length > 0) {
    return {
      unlocked: false,
      effectiveStatus: 'LOCKED_PENDING_MILESTONES',
      blockingMilestoneIds: blocking,
    };
  }

  if (params.currentStatus === 'LOCKED_PENDING_MILESTONES') {
    return {
      unlocked: true,
      effectiveStatus: 'READY_FOR_PAYMENT',
      blockingMilestoneIds: [],
    };
  }

  return {
    unlocked: true,
    effectiveStatus: params.currentStatus,
    blockingMilestoneIds: [],
  };
}

export const PortalIntakeStatusSchema = z.enum([
  'QUARANTINED_PENDING_REVIEW',
  'PROMOTED_TO_VAULT',
  'REJECTED',
]);
export type PortalIntakeStatus = z.infer<typeof PortalIntakeStatusSchema>;

export const CrossModuleLinkTypeSchema = z.enum([
  'PROPERTY_TO_CONTRACTS',
  'CONTRACTS_TO_LITIGATION',
  'CONTRACTS_COMPLIANCE_SYNC',
  'COMPLIANCE_TO_PROPERTY',
]);
export type CrossModuleLinkType = z.infer<typeof CrossModuleLinkTypeSchema>;

export const ReminderChannelSchema = z.enum(['EMAIL', 'SMS', 'WHATSAPP']);
export type ReminderChannel = z.infer<typeof ReminderChannelSchema>;

// ============================================================================
// 4. BUILT-IN CONVEYANCING JURISDICTION PACKS (NIGERIA DEFAULT + GLOBAL)
// ============================================================================

export interface ConveyancingTemplateItem {
  code: string;
  title: string;
  category: DueDiligenceCategory;
  authorityOrRegistry: string;
  requiresEvidenceDocument: boolean;
  defaultVisibleToPartyRoles: PartyRole[];
}

export const NIGERIA_CONVEYANCING_PACK: readonly ConveyancingTemplateItem[] = [
  {
    code: 'NG-DD-01',
    title: 'Root of Title Inspection (C of O / Registered Deed / Gazette)',
    category: 'TITLE_VERIFICATION',
    authorityOrRegistry: 'State Lands Bureau / Deeds Registry',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
  },
  {
    code: 'NG-DD-02',
    title: 'Official Land Registry Encumbrance & Charge Search',
    category: 'OFFICIAL_SEARCH',
    authorityOrRegistry: 'State Land Registry',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'EXTERNAL_COUNSEL'],
  },
  {
    code: 'NG-DD-03',
    title: 'Survey Plan Charting & Acquisition Clearance Verification',
    category: 'SURVEY_CHARTING',
    authorityOrRegistry: 'Office of the State Surveyor-General',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'SURVEYOR', 'AGENT'],
  },
  {
    code: 'NG-DD-04',
    title: 'Corporate Vendor / Developer CAC Status & Charge Search',
    category: 'CORPORATE_DUE_DILIGENCE',
    authorityOrRegistry: 'Corporate Affairs Commission (CAC)',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
  },
  {
    code: 'NG-DD-05',
    title: 'Lis Pendens / Court Litigation & Probate Registry Search',
    category: 'OFFICIAL_SEARCH',
    authorityOrRegistry: 'High Court & Probate Registry',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'EXTERNAL_COUNSEL'],
  },
  {
    code: 'NG-DD-06',
    title: "Governor's Consent, Stamp Duties & Deed Registration Perfection",
    category: 'GOVERNMENT_CONSENT',
    authorityOrRegistry: 'Lands Bureau & Federal/State Internal Revenue Service',
    requiresEvidenceDocument: true,
    defaultVisibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'AGENT'],
  },
];

// ============================================================================
// 5. API REQUEST / RESPONSE SCHEMAS
// ============================================================================

export const RegisterTenantSchema = z.object({
  tenantName: z.string().min(2).max(120),
  tenantType: TenantTypeSchema.default('LAW_FIRM'),
  jurisdiction: JurisdictionCodeSchema.default('NG'),
  defaultCurrency: CurrencyCodeSchema.default('NGN'),
  enabledModules: z.array(LegalModuleSchema).min(1).default(['PROPERTY']),
  requireMfaStepUp: z.boolean().default(true),
  adminFullName: z.string().min(2).max(120),
  adminEmail: z.string().email(),
  adminPassword: z.string().min(12).max(128),
});
export type RegisterTenantInput = z.infer<typeof RegisterTenantSchema>;

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  tenantId: z.string().uuid().optional(),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const StepUpMfaSchema = z.object({
  totpCode: z.string().regex(/^\d{6}$/),
  purpose: PermissionSchema,
});
export type StepUpMfaInput = z.infer<typeof StepUpMfaSchema>;

export const CreateMatterSchema = z.object({
  title: z.string().min(3).max(200),
  referenceCode: z.string().min(3).max(50),
  module: LegalModuleSchema.default('PROPERTY'),
  jurisdiction: JurisdictionCodeSchema.default('NG'),
  currency: CurrencyCodeSchema.default('NGN'),
  description: z.string().max(2000).optional(),
  isRestricted: z.boolean().default(false),
  /** A cleared conflict check; required when the firm turns that on. */
  conflictCheckId: z.string().uuid().optional(),
  propertyDetails: z
    .object({
      propertyAddress: z.string().min(5).max(300),
      titleType: z.string().min(2).max(120),
      titleReferenceNumber: z.string().max(120).optional(),
      surveyPlanNumber: z.string().max(120).optional(),
      localGovernmentArea: z.string().max(120).optional(),
      stateOrRegion: z.string().max(120).default('Lagos'),
      agreedPurchasePriceMinor: z.number().int().nonnegative(),
      seedDefaultConveyancingPack: z.boolean().default(true),
    })
    .optional(),
});
export type CreateMatterInput = z.infer<typeof CreateMatterSchema>;

const IsoTimestampSchema = z
  .string()
  .refine((val) => !Number.isNaN(Date.parse(val)), {
    message: 'Must be a valid ISO-8601 date or timestamp.',
  });

export const AddMatterPartySchema = z.object({
  email: z.string().email(),
  fullName: z.string().min(2).max(140),
  organizationName: z.string().max(140).optional(),
  partyRole: PartyRoleSchema,
  phoneWhatsapp: z.string().max(32).optional(),
  sensitiveTaxOrRegId: z.string().max(100).optional(),
  portalAccessEnabled: z.boolean().default(true),
  canSubmitQuarantinedIntake: z.boolean().default(false),
  portalInitialPassword: z.string().min(12).max(128).optional(),
});
export type AddMatterPartyInput = z.infer<typeof AddMatterPartySchema>;

export const EthicalWallRuleSchema = z.object({
  excludedUserId: z.string().uuid(),
  reason: z.string().min(5).max(500),
});
export type EthicalWallRuleInput = z.infer<typeof EthicalWallRuleSchema>;

export const UploadDocumentSchema = z.object({
  title: z.string().min(2).max(200),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(120),
  category: DocumentCategorySchema.default('OTHER'),
  contentBase64: z.string().min(4),
  extractedTextHint: z.string().max(50000).optional(),
  parentDocumentId: z.string().uuid().optional(),
  visibilityScope: VisibilityScopeSchema.default('INTERNAL_ONLY'),
  visibleToPartyRoles: z.array(PartyRoleSchema).default([]),
});
export type UploadDocumentInput = z.infer<typeof UploadDocumentSchema>;

export const ReviewAiExtractionSchema = z.object({
  decision: z.enum(['VERIFIED', 'EDITED_AND_VERIFIED', 'REJECTED']),
  reviewerNotes: z.string().max(1000).optional(),
  approvedClassification: DocumentCategorySchema.optional(),
  approvedSummary: z.string().max(2000).optional(),
  approvedParties: z.array(z.string()).optional(),
  approvedReferenceNumbers: z.array(z.string()).optional(),
  approvedObligations: z
    .array(
      z.object({
        title: z.string().min(2).max(200),
        dueDateIso: IsoTimestampSchema,
        obligationType: z.enum([
          'FILING',
          'RENEWAL',
          'PAYMENT_TERM',
          'DELIVERABLE',
          'CONSENT_EXPIRY',
          'HEARING_DATE',
        ]),
        reminderChannels: z.array(ReminderChannelSchema).default(['EMAIL']),
      }),
    )
    .optional(),
});
export type ReviewAiExtractionInput = z.infer<typeof ReviewAiExtractionSchema>;

export const CreateMilestoneSchema = z.object({
  title: z.string().min(2).max(200),
  description: z.string().max(1000).optional(),
  sequenceOrder: z.number().int().min(1),
  dueDateIso: IsoTimestampSchema.optional(),
  visibilityScope: VisibilityScopeSchema.default('ALL_PORTAL_PARTIES'),
  visibleToPartyRoles: z
    .array(PartyRoleSchema)
    .default(['CLIENT', 'BUYER', 'SELLER']),
});
export type CreateMilestoneInput = z.infer<typeof CreateMilestoneSchema>;

export const VerifyMilestoneSchema = z.object({
  evidenceDocumentVersionId: z.string().uuid(),
  verificationNotes: z.string().min(3).max(1000),
});
export type VerifyMilestoneInput = z.infer<typeof VerifyMilestoneSchema>;

export const CreatePaymentStageSchema = z.object({
  stageName: z.string().min(2).max(160),
  sequenceOrder: z.number().int().min(1),
  amountMinor: z.number().int().positive(),
  currency: CurrencyCodeSchema.default('NGN'),
  beneficiaryLabel: z.string().min(2).max(160),
  escrowOrAccountInstructions: z.string().max(500).optional(),
  prerequisiteMilestoneIds: z.array(z.string().uuid()).min(1),
  visibleToPartyRoles: z
    .array(PartyRoleSchema)
    .default(['CLIENT', 'BUYER', 'SELLER']),
});
export type CreatePaymentStageInput = z.infer<typeof CreatePaymentStageSchema>;

export const UpdateDueDiligenceItemSchema = z.object({
  status: DueDiligenceStatusSchema,
  findingsSummary: z.string().max(2000).optional(),
  evidenceDocumentVersionId: z.string().uuid().optional(),
  visibilityScope: VisibilityScopeSchema.optional(),
  visibleToPartyRoles: z.array(PartyRoleSchema).optional(),
});
export type UpdateDueDiligenceItemInput = z.infer<
  typeof UpdateDueDiligenceItemSchema
>;

export const SubmitPortalIntakeDropSchema = z.object({
  title: z.string().min(2).max(180),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(120),
  purpose: z.enum(['PAYMENT_RECEIPT', 'SURVEY_PLAN_SUBMISSION', 'KYC_DOCUMENT', 'OTHER']),
  linkedPaymentStageId: z.string().uuid().optional(),
  contentBase64: z.string().min(4),
  notes: z.string().max(1000).optional(),
});
export type SubmitPortalIntakeDropInput = z.infer<
  typeof SubmitPortalIntakeDropSchema
>;

export const CreateCrossModuleLinkSchema = z.object({
  targetModule: LegalModuleSchema,
  linkType: CrossModuleLinkTypeSchema,
  newMatterTitle: z.string().min(3).max(200),
  newMatterReferenceCode: z.string().min(3).max(50),
  carryOverDocumentIds: z.array(z.string().uuid()).default([]),
});
export type CreateCrossModuleLinkInput = z.infer<
  typeof CreateCrossModuleLinkSchema
>;

// ============================================================================
// OBLIGATION & DEADLINE ENGINE
// ============================================================================

export const ObligationTypeSchema = z.enum([
  'FILING',
  'RENEWAL',
  'PAYMENT_TERM',
  'DELIVERABLE',
  'CONSENT_EXPIRY',
  'HEARING_DATE',
]);
export type ObligationType = z.infer<typeof ObligationTypeSchema>;

export const ObligationStatusSchema = z.enum(['ACTIVE', 'FULFILLED', 'OVERDUE', 'CANCELLED']);
export type ObligationStatus = z.infer<typeof ObligationStatusSchema>;

/** Days before the due date on which reminders go out. */
export const DEFAULT_REMINDER_OFFSETS_DAYS = [30, 7, 1] as const;

const ReminderOffsetsSchema = z
  .array(z.number().int().min(0).max(365))
  .min(1)
  .max(6)
  .transform((v) => [...new Set(v)].sort((a, b) => b - a));

export const CreateObligationSchema = z.object({
  title: z.string().min(2).max(200),
  description: z.string().max(2000).optional(),
  obligationType: ObligationTypeSchema,
  dueDateIso: IsoTimestampSchema,
  reminderChannels: z.array(ReminderChannelSchema).min(1).max(3).default(['EMAIL']),
  reminderOffsetsDays: ReminderOffsetsSchema.default([...DEFAULT_REMINDER_OFFSETS_DAYS]),
  responsibleUserId: z.string().uuid().optional(),
  evidenceDocumentVersionId: z.string().uuid().optional(),
});
export type CreateObligationInput = z.infer<typeof CreateObligationSchema>;

export const UpdateObligationSchema = z
  .object({
    title: z.string().min(2).max(200).optional(),
    description: z.string().max(2000).optional(),
    dueDateIso: IsoTimestampSchema.optional(),
    reminderChannels: z.array(ReminderChannelSchema).min(1).max(3).optional(),
    reminderOffsetsDays: ReminderOffsetsSchema.optional(),
    responsibleUserId: z.string().uuid().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Provide at least one field to change.',
  });
export type UpdateObligationInput = z.infer<typeof UpdateObligationSchema>;

export const FulfilObligationSchema = z.object({
  evidenceDocumentVersionId: z.string().uuid().optional(),
  note: z.string().max(1000).optional(),
});

export const CancelObligationSchema = z.object({
  reason: z.string().min(5).max(500),
});

export const ListObligationsQuerySchema = z.object({
  status: ObligationStatusSchema.optional(),
  dueWithinDays: z.coerce.number().int().min(0).max(3650).optional(),
  matterId: z.string().uuid().optional(),
});

export const UpdateContactPhoneSchema = z.object({
  /** E.164, e.g. +2348031234567. Used for SMS / WhatsApp reminders. */
  phoneE164: z
    .string()
    .transform((v) => v.replace(/[\s()-]/g, ''))
    .pipe(z.string().regex(/^\+[1-9]\d{9,14}$/, 'Phone must be in international format, e.g. +2348031234567.'))
    .nullable(),
});

// ============================================================================
// FEES
// ============================================================================

export const FeeEntryTypeSchema = z.enum(['TIME', 'FIXED_FEE', 'DISBURSEMENT']);
export type FeeEntryType = z.infer<typeof FeeEntryTypeSchema>;

export const FeeStatusSchema = z.enum(['UNBILLED', 'INVOICED', 'PAID', 'WRITTEN_OFF']);
export type FeeStatus = z.infer<typeof FeeStatusSchema>;

const FeeCommonSchema = z.object({
  description: z.string().min(2).max(500),
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.'),
  billable: z.boolean().default(true),
});

export const RecordFeeEntrySchema = z.discriminatedUnion('entryType', [
  FeeCommonSchema.extend({
    entryType: z.literal('TIME'),
    minutes: z.number().int().min(1).max(24 * 60),
    hourlyRateMinor: z.number().int().min(0).max(1_000_000_000_00),
  }),
  FeeCommonSchema.extend({
    entryType: z.literal('FIXED_FEE'),
    amountMinor: z.number().int().min(0).max(1_000_000_000_000_00),
  }),
  FeeCommonSchema.extend({
    entryType: z.literal('DISBURSEMENT'),
    amountMinor: z.number().int().min(0).max(1_000_000_000_000_00),
    receiptDocumentVersionId: z.string().uuid().optional(),
  }),
]);
export type RecordFeeEntryInput = z.infer<typeof RecordFeeEntrySchema>;

export const UpdateFeeStatusSchema = z.object({
  status: FeeStatusSchema,
  invoiceReference: z.string().min(1).max(80).optional(),
  note: z.string().max(500).optional(),
});

/** Allowed fee status moves. PAID and WRITTEN_OFF are final. */
export const FEE_STATUS_TRANSITIONS: Record<FeeStatus, readonly FeeStatus[]> = {
  UNBILLED: ['INVOICED', 'WRITTEN_OFF'],
  INVOICED: ['PAID', 'WRITTEN_OFF', 'UNBILLED'],
  PAID: [],
  WRITTEN_OFF: [],
};

/** Time value in minor units, rounded half-up to the nearest minor unit. */
export function computeTimeFeeMinor(minutes: number, hourlyRateMinor: number): number {
  return Math.round((minutes * hourlyRateMinor) / 60);
}

// ============================================================================
// CONTRACTS MODULE
// ============================================================================

export const ContractTypeSchema = z.enum([
  'NDA',
  'SERVICE_AGREEMENT',
  'SUPPLY_AGREEMENT',
  'LEASE',
  'SALE_AGREEMENT',
  'EMPLOYMENT',
  'LOAN_AGREEMENT',
  'FACILITY_MANAGEMENT',
  'PARTNERSHIP',
  'OTHER',
]);
export type ContractType = z.infer<typeof ContractTypeSchema>;

export const ContractStatusSchema = z.enum(['DRAFT', 'ACTIVE', 'EXPIRED', 'TERMINATED']);
export type ContractStatus = z.infer<typeof ContractStatusSchema>;

const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Invalid date.');

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]{0,40})\s*\}\}/g;

/** Distinct placeholder names in a template body, in first-seen order. */
export function extractTemplatePlaceholders(body: string): string[] {
  const seen: string[] = [];
  for (const m of body.matchAll(PLACEHOLDER_RE)) {
    const name = m[1]!;
    if (!seen.includes(name)) seen.push(name);
  }
  return seen;
}

/** Fills {{placeholders}}. Throws listing every placeholder without a value. */
export function renderContractTemplate(body: string, values: Record<string, string>): string {
  const missing = extractTemplatePlaceholders(body).filter(
    (name) => !Object.prototype.hasOwnProperty.call(values, name) || values[name]!.trim() === '',
  );
  if (missing.length > 0) {
    throw new Error(`MISSING_TEMPLATE_VALUES: ${missing.join(', ')}`);
  }
  return body.replace(PLACEHOLDER_RE, (_all, name: string) => values[name]!);
}

export const CreateContractTemplateSchema = z.object({
  name: z.string().min(2).max(160),
  contractType: ContractTypeSchema,
  description: z.string().max(1000).optional(),
  body: z.string().min(20).max(200_000),
});

export const NewContractTemplateVersionSchema = z.object({
  body: z.string().min(20).max(200_000),
  description: z.string().max(1000).optional(),
});

const AlertOffsetsSchema = z
  .array(z.number().int().min(0).max(365))
  .min(1)
  .max(6)
  .transform((v) => [...new Set(v)].sort((a, b) => b - a));

const ContractTermsShape = {
  effectiveDate: IsoDateSchema.optional(),
  expiryDate: IsoDateSchema.optional(),
  autoRenews: z.boolean().optional(),
  renewalTermMonths: z.number().int().min(1).max(120).optional(),
  noticePeriodDays: z.number().int().min(0).max(730).optional(),
  contractValueMinor: z.number().int().min(0).optional(),
  governingLaw: z.string().max(120).optional(),
};

export const CreateContractSchema = z.object({
  title: z.string().min(2).max(200),
  contractType: ContractTypeSchema,
  counterpartyName: z.string().min(2).max(200),
  documentId: z.string().uuid().optional(),
  ownerUserId: z.string().uuid().optional(),
  alertOffsetsDays: AlertOffsetsSchema.optional(),
  ...ContractTermsShape,
});
export type CreateContractInput = z.infer<typeof CreateContractSchema>;

export const CreateContractFromTemplateSchema = z.object({
  templateId: z.string().uuid(),
  title: z.string().min(2).max(200),
  counterpartyName: z.string().min(2).max(200),
  values: z.record(z.string().max(2000)).default({}),
  ownerUserId: z.string().uuid().optional(),
  ...ContractTermsShape,
});

export const UpdateContractSchema = z
  .object({
    title: z.string().min(2).max(200).optional(),
    counterpartyName: z.string().min(2).max(200).optional(),
    documentId: z.string().uuid().optional(),
    ownerUserId: z.string().uuid().optional(),
    alertOffsetsDays: AlertOffsetsSchema.optional(),
    ...ContractTermsShape,
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Provide at least one field to change.',
  });

export const TerminateContractSchema = z.object({
  reason: z.string().min(5).max(500),
});

export const ExtractContractKeyTermsSchema = z.object({
  /** Text of the contract when the vault copy is not plain text (e.g. OCR output). */
  extractedText: z.string().min(20).max(500_000).optional(),
});

export const ReviewContractKeyTermsSchema = z.object({
  decision: z.enum(['VERIFIED', 'EDITED_AND_VERIFIED', 'REJECTED']),
  approved: z.object(ContractTermsShape).partial().optional(),
  reviewerNotes: z.string().max(1000).optional(),
});

export const ListContractsQuerySchema = z.object({
  status: ContractStatusSchema.optional(),
  contractType: ContractTypeSchema.optional(),
  expiringWithinDays: z.coerce.number().int().min(0).max(3650).optional(),
  matterId: z.string().uuid().optional(),
});

/** AI proposal for a contract's key terms. Never applied until a human verifies it. */
export interface ProposedContractKeyTerms {
  parties: string[];
  effectiveDate: string | null;
  expiryDate: string | null;
  termMonths: number | null;
  autoRenews: boolean | null;
  renewalTermMonths: number | null;
  noticePeriodDays: number | null;
  governingLaw: string | null;
  contractValueMinor: number | null;
  currency: string | null;
  citations: Array<{ field: string; excerpt: string }>;
}

export * from './court.js';
export * from './client-money.js';
export * from './fee-notes.js';
export * from './evidence.js';
export * from './property.js';
export * from './cac.js';
export * from './client-updates.js';
export * from './compliance.js';
export * from './signatures.js';
