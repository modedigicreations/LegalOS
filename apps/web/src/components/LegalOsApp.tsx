'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import {
  canExternalPartyViewItem,
  computePaymentStageGate,
  isAiExtractionHumanVerified,
  type AiReviewStatus,
  type DueDiligenceStatus,
  type LegalModule,
  type MilestoneStatus,
  type PartyRole,
  type PaymentStageStatus,
  type Permission,
  type VisibilityScope,
} from '@legalos/contracts';

interface VaultDoc {
  id: string;
  versionId: string;
  title: string;
  fileName: string;
  category: string;
  versionNo: number;
  sha256: string;
  visibilityScope: VisibilityScope;
  visibleToPartyRoles: PartyRole[];
}

interface QuarantinedAiItem {
  id: string;
  documentId: string;
  documentTitle: string;
  status: AiReviewStatus;
  proposedClassification: string;
  proposedParties: string[];
  proposedReferenceNumbers: string[];
  proposedObligationTitle: string;
  proposedObligationDue: string;
  sourceQuote: string;
  duplicateFlag: boolean;
  verifiedBy?: string;
}

interface DueDiligenceRow {
  id: string;
  code: string;
  title: string;
  authority: string;
  status: DueDiligenceStatus;
  evidenceVersionId: string | null;
  visibilityScope: VisibilityScope;
  visibleToPartyRoles: PartyRole[];
}

interface MilestoneRow {
  id: string;
  seq: number;
  title: string;
  status: MilestoneStatus;
  evidenceSha256: string | null;
  visibilityScope: VisibilityScope;
  visibleToPartyRoles: PartyRole[];
}

interface PaymentStageRow {
  id: string;
  seq: number;
  stageName: string;
  amountMinor: number;
  currency: 'NGN' | 'USD';
  beneficiary: string;
  escrowAccount: string;
  prerequisiteMilestoneIds: string[];
  status: PaymentStageStatus;
  visibleToPartyRoles: PartyRole[];
}

interface AuditRow {
  seqNo: number;
  action: string;
  actorMode: 'WORKSPACE' | 'PORTAL';
  actor: string;
  prevHashShort: string;
  entryHashShort: string;
  evidenceShaShort: string | null;
  timestamp: string;
}

interface IntakeDropRow {
  id: string;
  title: string;
  fileName: string;
  submittedByRole: PartyRole;
  purpose: string;
  sha256: string;
  status: 'QUARANTINED_PENDING_REVIEW' | 'PROMOTED_TO_VAULT' | 'REJECTED';
}

function formatMoney(amountMinor: number, currency: 'NGN' | 'USD'): string {
  const major = amountMinor / 100;
  return new Intl.NumberFormat('en-NG', {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(major);
}

export function LegalOsApp() {
  const baseId = useId();
  const stepUpDialogRef = useRef<HTMLDialogElement | null>(null);
  const intakeDialogRef = useRef<HTMLDialogElement | null>(null);

  const [persona, setPersona] = useState<'WORKSPACE' | 'PORTAL'>('WORKSPACE');
  const [workspaceView, setWorkspaceView] = useState<
    'CONVEYANCING' | 'VAULT_AI' | 'PAYMENTS' | 'SECURITY_AUDIT' | 'MODULES'
  >('CONVEYANCING');
  const [portalPartyRole, setPortalPartyRole] = useState<PartyRole>('BUYER');
  const [selectedPortalMatter, setSelectedPortalMatter] = useState<
    'M-PROP-IKOYI' | 'M-COMP-VANGUARD'
  >('M-PROP-IKOYI');

  const [politeAnnouncement, setPoliteAnnouncement] = useState('');
  const [securityAlert, setSecurityAlert] = useState<string | null>(null);

  // Tenant modules (demonstrating commercial upsell without data migration)
  const [enabledModules, setEnabledModules] = useState<LegalModule[]>([
    'PROPERTY',
    'CONTRACTS',
  ]);
  const [crossModuleLinks, setCrossModuleLinks] = useState<
    Array<{ from: string; to: string; linkType: string }>
  >([
    {
      from: 'LOS-NG-2026-014 (Ikoyi Waterfront Acquisition — Property)',
      to: 'LOS-NG-2026-041 (Facility & Jetty Service SLA — Contracts)',
      linkType: 'PROPERTY_TO_CONTRACTS',
    },
  ]);

  // Core WORM Vault state
  const [documents, setDocuments] = useState<VaultDoc[]>([
    {
      id: 'doc-cofo',
      versionId: 'ver-cofo-1',
      title: 'Certificate of Occupancy — Plot 14 Banana Island Foreshore',
      fileName: 'ikoyi-c-of-o-vol42-p19.pdf',
      category: 'CERTIFICATE_OF_OCCUPANCY',
      versionNo: 1,
      sha256:
        '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'doc-search',
      versionId: 'ver-search-1',
      title: 'Lagos Land Registry Certified Search Report',
      fileName: 'lrs-encumbrance-search-clean.pdf',
      category: 'SEARCH_REPORT',
      versionNo: 1,
      sha256:
        '4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'doc-survey',
      versionId: 'ver-survey-1',
      title: 'Registered Survey Plan SURV/LA/2026/88412',
      fileName: 'survey-plan-charting.pdf',
      category: 'SURVEY_PLAN',
      versionNo: 1,
      sha256:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SURVEYOR', 'AGENT'],
    },
    {
      id: 'doc-priv-memo',
      versionId: 'ver-memo-1',
      title: 'Privileged Counsel Risk Opinion on Stamp Duty Structuring',
      fileName: 'privileged-internal-opinion.pdf',
      category: 'CORRESPONDENCE',
      versionNo: 1,
      sha256:
        '7902699be42c8a8e46fbbb4501726517e86b22c56a189f7625a6da49081b2451',
      visibilityScope: 'INTERNAL_ONLY',
      visibleToPartyRoles: [],
    },
  ]);

  // Quarantined AI Extractions (Human-in-the-loop mandatory!)
  const [aiQueue, setAiQueue] = useState<QuarantinedAiItem[]>([
    {
      id: 'ai-ext-1',
      documentId: 'doc-deed-draft',
      documentTitle: 'Draft Deed of Assignment & Governor Consent Undertaking',
      status: 'PENDING_REVIEW',
      proposedClassification: 'DEED_OF_ASSIGNMENT',
      proposedParties: [
        'Lagoon Crest Developments Ltd (RC-1849201)',
        'Adaeze Nwosu (Buyer)',
      ],
      proposedReferenceNumbers: ['RC-1849201', 'LRS/IKY/2026/9921'],
      proposedObligationTitle:
        "Submit Governor's Consent & Stamp Duty Perfection Filing within 30 days of execution",
      proposedObligationDue: '2027-01-15',
      sourceQuote:
        'Clause 8.2: Vendor and Assignee covenant to lodge Governor’s Consent application at Lagos Lands Bureau on or before 15 January 2027 (Ref LRS/IKY/2026/9921).',
      duplicateFlag: false,
    },
  ]);

  const [verifiedObligations, setVerifiedObligations] = useState<
    Array<{ id: string; title: string; dueDate: string; channels: string[] }>
  >([
    {
      id: 'ob-1',
      title: 'Annual Land Use Charge Verification Receipt Check',
      dueDate: '2026-12-20',
      channels: ['EMAIL', 'WHATSAPP'],
    },
  ]);

  // Conveyancing Due Diligence Checklist (Nigeria Pack)
  const [dueDiligence, setDueDiligence] = useState<DueDiligenceRow[]>([
    {
      id: 'dd-1',
      code: 'NG-DD-01',
      title: 'Root of Title Inspection (C of O Vol 42 Page 19)',
      authority: 'Lagos State Lands Bureau',
      status: 'VERIFIED',
      evidenceVersionId: 'ver-cofo-1',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'dd-2',
      code: 'NG-DD-02',
      title: 'Official Land Registry Encumbrance & Charge Search',
      authority: 'Lagos Land Registry',
      status: 'VERIFIED',
      evidenceVersionId: 'ver-search-1',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'dd-3',
      code: 'NG-DD-03',
      title: 'Survey Plan Charting & Acquisition Clearance Verification',
      authority: 'Office of the State Surveyor-General',
      status: 'IN_PROGRESS',
      evidenceVersionId: 'ver-survey-1',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SURVEYOR', 'AGENT'],
    },
    {
      id: 'dd-4',
      code: 'NG-DD-04',
      title: 'Corporate Developer CAC Status & Charge Search (RC-1849201)',
      authority: 'Corporate Affairs Commission (CAC)',
      status: 'PENDING',
      evidenceVersionId: null,
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'dd-5',
      code: 'NG-DD-06',
      title: "Governor's Consent, Stamp Duties & Deed Registration",
      authority: 'Lands Bureau & FIRS Stamp Duties',
      status: 'PENDING',
      evidenceVersionId: null,
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'AGENT'],
    },
  ]);

  // Milestones & Milestone-Linked Payment Stages
  const [milestones, setMilestones] = useState<MilestoneRow[]>([
    {
      id: 'ms-1',
      seq: 1,
      title: 'Root of Title & Official Land Registry Search Verified',
      status: 'VERIFIED',
      evidenceSha256: '4b227777d4dd...acdabf8a',
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'EXTERNAL_COUNSEL'],
    },
    {
      id: 'ms-2',
      seq: 2,
      title: 'Surveyor-General Charting & Physical Beacon Clearance Verified',
      status: 'IN_PROGRESS',
      evidenceSha256: null,
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SURVEYOR', 'AGENT'],
    },
    {
      id: 'ms-3',
      seq: 3,
      title: 'Deed of Assignment Executed & Governor Consent Lodged',
      status: 'PENDING',
      evidenceSha256: null,
      visibilityScope: 'SELECTED_PARTY_ROLES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER', 'AGENT'],
    },
  ]);

  const [paymentStages] = useState<PaymentStageRow[]>([
    {
      id: 'ps-1',
      seq: 1,
      stageName: 'Tranche 1 — Post-Title Search Escrow Deposit (10%)',
      amountMinor: 45_000_000_00,
      currency: 'NGN',
      beneficiary: 'Aluko & Partners Client Trust Escrow',
      escrowAccount: 'Zenith Client Trust A/C 1019928471 (Ref: LOS-IKY-014)',
      prerequisiteMilestoneIds: ['ms-1'],
      status: 'READY_FOR_PAYMENT',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
    },
    {
      id: 'ps-2',
      seq: 2,
      stageName: 'Tranche 2 — Post-Survey Charting Verification Stage (40%)',
      amountMinor: 180_000_000_00,
      currency: 'NGN',
      beneficiary: 'Aluko & Partners Client Trust Escrow',
      escrowAccount: 'Zenith Client Trust A/C 1019928471 (Ref: LOS-IKY-014-T2)',
      prerequisiteMilestoneIds: ['ms-1', 'ms-2'],
      status: 'LOCKED_PENDING_MILESTONES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
    },
    {
      id: 'ps-3',
      seq: 3,
      stageName: 'Tranche 3 — Completion & Consent Lodgement Balance (50%)',
      amountMinor: 225_000_000_00,
      currency: 'NGN',
      beneficiary: 'Lagoon Crest Developments Settlement Escrow',
      escrowAccount: 'Stanbic Completion Escrow A/C 0048192011',
      prerequisiteMilestoneIds: ['ms-1', 'ms-2', 'ms-3'],
      status: 'LOCKED_PENDING_MILESTONES',
      visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
    },
  ]);

  // Ethical Walls & Audit Chain
  const [ethicalWalls, setEthicalWalls] = useState([
    {
      id: 'ew-1',
      excludedLawyer: 'Tunde Bakare (Partner — Corporate Practice)',
      reason:
        'Conflict Wall: Previously advised Lagoon Crest Developments Ltd on unrelated JV financing.',
      enforcedAt: '2026-12-04T18:20:00Z',
    },
  ]);

  const [auditChain, setAuditChain] = useState<AuditRow[]>([
    {
      seqNo: 1,
      action: 'TENANT_BOOTSTRAPPED',
      actorMode: 'WORKSPACE',
      actor: 'funke.aluko@alukolaw.ng',
      prevHashShort: '000000000000',
      entryHashShort: 'a41e9c02d871',
      evidenceShaShort: null,
      timestamp: '2026-12-04T18:00:00Z',
    },
    {
      seqNo: 2,
      action: 'ETHICAL_WALL_ENFORCED',
      actorMode: 'WORKSPACE',
      actor: 'funke.aluko@alukolaw.ng',
      prevHashShort: 'a41e9c02d871',
      entryHashShort: 'c882f91b340e',
      evidenceShaShort: null,
      timestamp: '2026-12-04T18:20:00Z',
    },
    {
      seqNo: 3,
      action: 'DOCUMENT_VAULTED_WORM',
      actorMode: 'WORKSPACE',
      actor: 'funke.aluko@alukolaw.ng',
      prevHashShort: 'c882f91b340e',
      entryHashShort: '7f901bc44a12',
      evidenceShaShort: '4b227777d4dd',
      timestamp: '2026-12-04T18:45:00Z',
    },
    {
      seqNo: 4,
      action: 'MILESTONE_VERIFIED',
      actorMode: 'WORKSPACE',
      actor: 'funke.aluko@alukolaw.ng',
      prevHashShort: '7f901bc44a12',
      entryHashShort: 'e19d4402fb89',
      evidenceShaShort: '4b227777d4dd',
      timestamp: '2026-12-04T19:10:00Z',
    },
  ]);

  const [intakeDrops, setIntakeDrops] = useState<IntakeDropRow[]>([
    {
      id: 'drop-1',
      title: 'Tranche 1 Escrow Transfer Advice (NGN 45,000,000)',
      fileName: 'zenith-transfer-receipt-tranche1.pdf',
      submittedByRole: 'BUYER',
      purpose: 'PAYMENT_RECEIPT',
      sha256: '3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b',
      status: 'QUARANTINED_PENDING_REVIEW',
    },
  ]);

  // Step-Up MFA modal state
  const [pendingStepUpAction, setPendingStepUpAction] = useState<{
    purpose: Permission;
    label: string;
    onConfirmed: () => void;
  } | null>(null);
  const [totpInput, setTotpInput] = useState('');
  const [totpError, setTotpError] = useState<string | null>(null);
  const [aiDecisionRadio, setAiDecisionRadio] = useState<
    'VERIFIED' | 'EDITED_AND_VERIFIED' | 'REJECTED'
  >('VERIFIED');

  // Portal intake form state
  const [intakeTitle, setIntakeTitle] = useState('');
  const [intakeFileName, setIntakeFileName] = useState('survey-charting-update.pdf');
  const [intakeError, setIntakeError] = useState<string | null>(null);

  // Reset native <dialog> returnValue on close per modern-web-guidance dialog guide
  useEffect(() => {
    const dlg = stepUpDialogRef.current;
    if (!dlg) return;
    const handleClose = () => {
      dlg.returnValue = '';
    };
    dlg.addEventListener('close', handleClose);
    return () => dlg.removeEventListener('close', handleClose);
  }, []);

  useEffect(() => {
    const dlg = intakeDialogRef.current;
    if (!dlg) return;
    const handleClose = () => {
      dlg.returnValue = '';
    };
    dlg.addEventListener('close', handleClose);
    return () => dlg.removeEventListener('close', handleClose);
  }, []);

  useEffect(() => {
    document.title =
      persona === 'WORKSPACE'
        ? 'Law Firm Workspace — Aluko & Partners LP | LegalOS'
        : 'Unified Client Portal — Adaeze Nwosu | LegalOS';
  }, [persona]);

  async function computeBrowserSha256Short(input: string): Promise<string> {
    if (typeof window !== 'undefined' && window.crypto?.subtle) {
      const digest = await window.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(input),
      );
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 12);
    }
    return 'f4a9b2019c8e';
  }

  function appendAuditRow(
    action: string,
    actorMode: 'WORKSPACE' | 'PORTAL',
    actor: string,
    evidenceShaShort: string | null = null,
  ) {
    const timestamp = new Date().toISOString();
    void computeBrowserSha256Short(
      `${action}|${actorMode}|${actor}|${evidenceShaShort ?? ''}|${timestamp}`,
    ).then((entryHashShort) => {
      setAuditChain((prev) => {
        const head = prev[prev.length - 1];
        const nextSeq = (head?.seqNo ?? 0) + 1;
        const prevHashShort = head?.entryHashShort ?? '000000000000';
        return [
          ...prev,
          {
            seqNo: nextSeq,
            action,
            actorMode,
            actor,
            prevHashShort,
            entryHashShort,
            evidenceShaShort,
            timestamp,
          },
        ];
      });
    });
  }

  function requestStepUpMfa(
    purpose: Permission,
    label: string,
    onConfirmed: () => void,
  ) {
    setTotpInput('');
    setTotpError(null);
    setSecurityAlert(null);
    setPendingStepUpAction({ purpose, label, onConfirmed });
    stepUpDialogRef.current?.showModal();
  }

  function handleStepUpSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!/^\d{6}$/.test(totpInput)) {
      setTotpError('Enter a valid 6-digit authenticator code (e.g. 246810).');
      return;
    }
    const action = pendingStepUpAction;
    stepUpDialogRef.current?.close('verified');
    if (action) {
      appendAuditRow(
        `STEP_UP_MFA_VERIFIED (${action.purpose})`,
        'WORKSPACE',
        'funke.aluko@alukolaw.ng',
      );
      action.onConfirmed();
    }
  }

  function approveAiExtraction(item: QuarantinedAiItem) {
    requestStepUpMfa(
      'ai:review_verify',
      `Approve AI Extraction (${aiDecisionRadio}) for "${item.documentTitle}"`,
      () => {
        setAiQueue((prev) =>
          prev.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  status: aiDecisionRadio,
                  verifiedBy: 'funke.aluko@alukolaw.ng',
                }
              : row,
          ),
        );
        if (isAiExtractionHumanVerified(aiDecisionRadio)) {
          setVerifiedObligations((prev) => [
            ...prev,
            {
              id: `ob-${Date.now()}`,
              title: item.proposedObligationTitle,
              dueDate: item.proposedObligationDue,
              channels: ['EMAIL', 'SMS', 'WHATSAPP'],
            },
          ]);
        }
        appendAuditRow(
          `AI_EXTRACTION_${aiDecisionRadio}`,
          'WORKSPACE',
          'funke.aluko@alukolaw.ng',
          'e3b0c44298fc',
        );
        setPoliteAnnouncement(
          `AI extraction marked ${aiDecisionRadio} and recorded in tamper-evident audit chain.`,
        );
      },
    );
  }

  function verifySurveyMilestone() {
    requestStepUpMfa(
      'milestone:verify',
      'Verify Milestone 2 (Surveyor-General Charting) with WORM Evidence SURV/LA/2026/88412',
      () => {
        setMilestones((prev) =>
          prev.map((m) =>
            m.id === 'ms-2'
              ? {
                  ...m,
                  status: 'VERIFIED',
                  evidenceSha256: 'e3b0c44298fc...52b855',
                }
              : m,
          ),
        );
        setDueDiligence((prev) =>
          prev.map((d) =>
            d.id === 'dd-3' ? { ...d, status: 'VERIFIED' } : d,
          ),
        );
        appendAuditRow(
          'MILESTONE_VERIFIED (Survey Charting -> Tranche 2 Unlocked)',
          'WORKSPACE',
          'funke.aluko@alukolaw.ng',
          'e3b0c44298fc',
        );
        setPoliteAnnouncement(
          'Milestone 2 verified. Payment Stage Tranche 2 is now unlocked for buyer settlement.',
        );
      },
    );
  }

  function promoteQuarantinedDrop(drop: IntakeDropRow) {
    setIntakeDrops((prev) =>
      prev.map((d) =>
        d.id === drop.id ? { ...d, status: 'PROMOTED_TO_VAULT' } : d,
      ),
    );
    setDocuments((prev) => [
      {
        id: `doc-${Date.now()}`,
        versionId: `ver-${Date.now()}`,
        title: drop.title,
        fileName: drop.fileName,
        category: drop.purpose,
        versionNo: 1,
        sha256: drop.sha256,
        visibilityScope: 'SELECTED_PARTY_ROLES',
        visibleToPartyRoles: ['CLIENT', 'BUYER', 'SELLER'],
      },
      ...prev,
    ]);
    appendAuditRow(
      'PORTAL_INTAKE_PROMOTED_TO_WORM_VAULT',
      'WORKSPACE',
      'funke.aluko@alukolaw.ng',
      drop.sha256.slice(0, 12),
    );
    setPoliteAnnouncement(
      `Quarantined submission "${drop.title}" promoted to WORM Vault.`,
    );
  }

  function handlePortalIntakeSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (intakeTitle.trim().length < 3) {
      setIntakeError('Provide a descriptive title (minimum 3 characters).');
      return;
    }
    if (
      intakeFileName.endsWith('.exe') ||
      intakeFileName.endsWith('.html') ||
      intakeFileName.endsWith('.svg')
    ) {
      setIntakeError(
        'Active scripts and executables (.html, .svg, .exe) are blocked by LegalOS quarantine policy.',
      );
      return;
    }
    const fakeSha =
      'b1946ac92492d2347c6235b4d2611184a5f29910e829172ab918c7712190ef12';
    setIntakeDrops((prev) => [
      {
        id: `drop-${Date.now()}`,
        title: intakeTitle.trim(),
        fileName: intakeFileName.trim(),
        submittedByRole: portalPartyRole,
        purpose:
          portalPartyRole === 'SURVEYOR'
            ? 'SURVEY_PLAN_SUBMISSION'
            : 'PAYMENT_RECEIPT',
        sha256: fakeSha,
        status: 'QUARANTINED_PENDING_REVIEW',
      },
      ...prev,
    ]);
    appendAuditRow(
      'PORTAL_QUARANTINED_INTAKE_SUBMITTED',
      'PORTAL',
      'adaeze.nwosu@investor.ng',
      fakeSha.slice(0, 12),
    );
    setIntakeTitle('');
    setIntakeError(null);
    intakeDialogRef.current?.close('submitted');
    setPoliteAnnouncement(
      'Submission placed in encrypted quarantine queue awaiting lawyer verification.',
    );
  }

  const milestoneLookup = new Map(
    milestones.map((m) => [
      m.id,
      {
        id: m.id,
        status: m.status,
        evidenceDocumentVersionId: m.evidenceSha256,
      },
    ]),
  );

  // Filtered projections for Unified Client Portal ("One Client, One Portal" + Party Role ABAC/RLS)
  const portalVisibleDocs = documents.filter((d) =>
    canExternalPartyViewItem({
      visibilityScope: d.visibilityScope,
      allowedPartyRoles: d.visibleToPartyRoles,
      viewerPartyRole: portalPartyRole,
    }),
  );

  const portalVisibleDueDiligence = dueDiligence.filter((dd) =>
    canExternalPartyViewItem({
      visibilityScope: dd.visibilityScope,
      allowedPartyRoles: dd.visibleToPartyRoles,
      viewerPartyRole: portalPartyRole,
    }),
  );

  const portalVisibleMilestones = milestones.filter((ms) =>
    canExternalPartyViewItem({
      visibilityScope: ms.visibilityScope,
      allowedPartyRoles: ms.visibleToPartyRoles,
      viewerPartyRole: portalPartyRole,
    }),
  );

  const portalVisibleStages = paymentStages.filter((ps) =>
    canExternalPartyViewItem({
      visibilityScope: 'SELECTED_PARTY_ROLES',
      allowedPartyRoles: ps.visibleToPartyRoles,
      viewerPartyRole: portalPartyRole,
    }),
  );

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div>
            <strong style={{ fontSize: '1.25rem', letterSpacing: '-0.02em' }}>
              LegalOS
            </strong>{' '}
            <span className="badge badge-ok" style={{ marginInlineStart: '0.5rem' }}>
              RLS + WORM + AES-256-GCM + Audit Hash-Chain
            </span>
          </div>

          <nav aria-label="Persona switcher">
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className={
                  persona === 'WORKSPACE' ? 'btn' : 'btn btn-secondary'
                }
                aria-current={persona === 'WORKSPACE' ? 'page' : undefined}
                onClick={() => setPersona('WORKSPACE')}
              >
                Law Firm Workspace (Aluko &amp; Partners)
              </button>
              <button
                type="button"
                className={persona === 'PORTAL' ? 'btn' : 'btn btn-secondary'}
                aria-current={persona === 'PORTAL' ? 'page' : undefined}
                onClick={() => setPersona('PORTAL')}
              >
                Unified Client Portal (&ldquo;One Client, One Portal&rdquo;)
              </button>
            </div>
          </nav>
        </div>
      </header>

      <main className="main-shell">
        <div
          role="status"
          aria-live="polite"
          className="visually-hidden"
        >
          {politeAnnouncement}
        </div>

        {securityAlert && (
          <div
            role="alert"
            className="card"
            style={{
              background: 'var(--danger-bg)',
              color: 'var(--danger-text)',
              marginBlockEnd: '1rem',
            }}
          >
            <strong>Security Policy Enforcement:</strong> {securityAlert}
          </div>
        )}

        {persona === 'WORKSPACE' ? (
          <>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '1rem',
                marginBlockEnd: '1.25rem',
              }}
            >
              <div>
                <h1
                  id="main-heading"
                  tabIndex={-1}
                  style={{ margin: '0 0 0.25rem', fontSize: '1.65rem' }}
                >
                  Matter File: LOS-NG-2026-014 — Plot 14 Banana Island Waterfront Acquisition
                </h1>
                <p style={{ margin: 0, color: 'var(--text-muted)' }}>
                  Module: <strong>LegalOS Property (Conveyancing)</strong> ·
                  Jurisdiction: <strong>Nigeria (Lagos Lands Bureau / CAC)</strong> ·
                  Consideration: <strong>{formatMoney(450_000_000_00, 'NGN')}</strong>
                </p>
              </div>
              <span className="badge badge-ok">
                Audit Chain Verified ({auditChain.length} linked HMAC blocks)
              </span>
            </div>

            <div className="grid-cards">
              <div className="card">
                <h2 style={{ margin: '0 0 0.35rem', fontSize: '1rem' }}>
                  Due Diligence &amp; Searches
                </h2>
                <p style={{ margin: 0, fontSize: '1.5rem', fontWeight: 700 }}>
                  {dueDiligence.filter((d) => d.status === 'VERIFIED').length} /{' '}
                  {dueDiligence.length} Verified
                </p>
                <p style={{ margin: '0.25rem 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
                  Every verification requires immutable WORM documentary proof.
                </p>
              </div>

              <div className="card">
                <h2 style={{ margin: '0 0 0.35rem', fontSize: '1rem' }}>
                  AI Review Quarantine
                </h2>
                <p style={{ margin: 0, fontSize: '1.5rem', fontWeight: 700 }}>
                  {aiQueue.filter((a) => a.status === 'PENDING_REVIEW').length}{' '}
                  Pending Human Check
                </p>
                <p style={{ margin: '0.25rem 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
                  Zero unverified AI extractions can arm reminders or reach clients.
                </p>
              </div>

              <div className="card">
                <h2 style={{ margin: '0 0 0.35rem', fontSize: '1rem' }}>
                  Ethical Walls &amp; Privilege
                </h2>
                <p style={{ margin: 0, fontSize: '1.5rem', fontWeight: 700 }}>
                  {ethicalWalls.length} Active Barrier ·{' '}
                  {documents.filter((d) => d.visibilityScope === 'INTERNAL_ONLY').length}{' '}
                  Privileged Docs
                </p>
                <p style={{ margin: '0.25rem 0 0', color: 'var(--text-muted)', fontSize: '0.875rem' }}>
                  Enforced inside PostgreSQL Row-Level Security policies.
                </p>
              </div>
            </div>

            <nav aria-label="Matter workspace sections">
              <ul className="nav-pills" role="list">
                <li>
                  <button
                    type="button"
                    className="nav-pill-btn"
                    aria-current={
                      workspaceView === 'CONVEYANCING' ? 'page' : undefined
                    }
                    onClick={() => setWorkspaceView('CONVEYANCING')}
                  >
                    1. Conveyancing &amp; Searches Board
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="nav-pill-btn"
                    aria-current={
                      workspaceView === 'VAULT_AI' ? 'page' : undefined
                    }
                    onClick={() => setWorkspaceView('VAULT_AI')}
                  >
                    2. WORM Vault &amp; AI Review Bench
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="nav-pill-btn"
                    aria-current={
                      workspaceView === 'PAYMENTS' ? 'page' : undefined
                    }
                    onClick={() => setWorkspaceView('PAYMENTS')}
                  >
                    3. Milestone Payment Staging &amp; Intake
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="nav-pill-btn"
                    aria-current={
                      workspaceView === 'SECURITY_AUDIT' ? 'page' : undefined
                    }
                    onClick={() => setWorkspaceView('SECURITY_AUDIT')}
                  >
                    4. Ethical Walls &amp; Hash-Chain Audit
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="nav-pill-btn"
                    aria-current={
                      workspaceView === 'MODULES' ? 'page' : undefined
                    }
                    onClick={() => setWorkspaceView('MODULES')}
                  >
                    5. Cross-Module Handoffs ({enabledModules.length}/4 Active)
                  </button>
                </li>
              </ul>
            </nav>

            {workspaceView === 'CONVEYANCING' && (
              <section aria-labelledby={`${baseId}-dd-heading`}>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '1rem',
                    marginBlockEnd: '1rem',
                  }}
                >
                  <h2 id={`${baseId}-dd-heading`} style={{ margin: 0 }}>
                    Conveyancing Due Diligence &amp; Multi-Party Visibility Matrix
                  </h2>
                  {milestones.find((m) => m.id === 'ms-2')?.status !==
                    'VERIFIED' && (
                    <button
                      type="button"
                      className="btn"
                      onClick={verifySurveyMilestone}
                    >
                      Verify Survey Charting Milestone (Requires MFA Step-Up)
                    </button>
                  )}
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={`${baseId}-dd-caption`}
                  className="table-wrapper"
                >
                  <table
                    className="data-table"
                    style={
                      {
                        '--label-2': '"Registry / Authority"',
                        '--label-3': '"Status"',
                        '--label-4': '"Chain-of-Custody Proof"',
                        '--label-5': '"Authorized External Parties"',
                      } as React.CSSProperties
                    }
                  >
                    <caption id={`${baseId}-dd-caption`}>
                      Nigerian Conveyancing Due Diligence Checklist &amp; Party Access
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Checklist Item</th>
                        <th scope="col">Registry / Authority</th>
                        <th scope="col">Status</th>
                        <th scope="col">Chain-of-Custody Proof</th>
                        <th scope="col">Authorized External Parties</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dueDiligence.map((item) => (
                        <tr key={item.id}>
                          <th scope="row">
                            <div>{item.code}</div>
                            <div style={{ fontWeight: 400 }}>{item.title}</div>
                          </th>
                          <td>{item.authority}</td>
                          <td>
                            <span
                              className={
                                item.status === 'VERIFIED'
                                  ? 'badge badge-ok'
                                  : item.status === 'IN_PROGRESS'
                                    ? 'badge badge-warn'
                                    : 'badge badge-neutral'
                              }
                            >
                              {item.status}
                            </span>
                          </td>
                          <td>
                            {item.evidenceVersionId ? (
                              <span className="mono-hash">
                                WORM:{item.evidenceVersionId}
                              </span>
                            ) : (
                              <span style={{ color: 'var(--text-muted)' }}>
                                Evidence required before verification
                              </span>
                            )}
                          </td>
                          <td>{item.visibleToPartyRoles.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {workspaceView === 'VAULT_AI' && (
              <div style={{ display: 'grid', gap: '1.5rem' }}>
                <section aria-labelledby={`${baseId}-ai-heading`} className="card">
                  <h2 id={`${baseId}-ai-heading`} style={{ marginTop: 0 }}>
                    Mandatory Human-in-the-Loop AI Document Review Bench
                  </h2>
                  <p style={{ color: 'var(--text-muted)' }}>
                    Zero-retention AI proposals stay quarantined in{' '}
                    <code>PENDING_REVIEW</code>. A licensed lawyer must inspect
                    the source citation and complete MFA step-up before any
                    obligation is armed.
                  </p>

                  {aiQueue.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '0.5rem',
                        padding: '1rem',
                        background: 'var(--bg-subtle)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '0.5rem',
                        }}
                      >
                        <strong>{item.documentTitle}</strong>
                        <span
                          className={
                            isAiExtractionHumanVerified(item.status)
                              ? 'badge badge-ok'
                              : 'badge badge-warn'
                          }
                        >
                          {item.status}
                        </span>
                      </div>

                      <blockquote
                        style={{
                          margin: '0.75rem 0',
                          padding: '0.75rem',
                          background: 'var(--bg-surface)',
                          borderInlineStart: '4px solid var(--accent)',
                        }}
                      >
                        <strong>Source Citation:</strong> &ldquo;{item.sourceQuote}
                        &rdquo;
                      </blockquote>

                      <p style={{ margin: '0.35rem 0' }}>
                        <strong>Proposed Classification:</strong>{' '}
                        <code>{item.proposedClassification}</code> ·{' '}
                        <strong>Extracted Refs:</strong>{' '}
                        {item.proposedReferenceNumbers.join(', ')}
                      </p>
                      <p style={{ margin: '0.35rem 0 1rem' }}>
                        <strong>Candidate Obligation:</strong>{' '}
                        {item.proposedObligationTitle} (Due:{' '}
                        {item.proposedObligationDue})
                      </p>

                      {item.status === 'PENDING_REVIEW' ? (
                        <div>
                          <fieldset
                            style={{
                              border: '1px solid var(--border-subtle)',
                              borderRadius: '0.5rem',
                              padding: '0.75rem 1rem',
                              marginBlockEnd: '1rem',
                              background: 'var(--bg-surface)',
                            }}
                          >
                            <legend style={{ fontWeight: 700 }}>
                              Lawyer Verification Decision
                            </legend>
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: '1.25rem',
                              }}
                            >
                              {(
                                [
                                  ['VERIFIED', 'Verify & Arm Obligation'],
                                  [
                                    'EDITED_AND_VERIFIED',
                                    'Edit & Verify Canonical Record',
                                  ],
                                  ['REJECTED', 'Reject AI Proposal'],
                                ] as const
                              ).map(([val, label]) => {
                                const rId = `${baseId}-ai-${val}`;
                                return (
                                  <div
                                    key={val}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: '0.4rem',
                                    }}
                                  >
                                    <input
                                      type="radio"
                                      id={rId}
                                      name="ai-review-decision"
                                      value={val}
                                      checked={aiDecisionRadio === val}
                                      onChange={() => setAiDecisionRadio(val)}
                                    />
                                    <label htmlFor={rId}>{label}</label>
                                  </div>
                                );
                              })}
                            </div>
                          </fieldset>

                          <button
                            type="button"
                            className="btn"
                            onClick={() => approveAiExtraction(item)}
                          >
                            Confirm Human Review (MFA Step-Up)
                          </button>
                        </div>
                      ) : (
                        <p style={{ margin: 0, fontWeight: 600 }}>
                          Reviewed by {item.verifiedBy} — recorded in hash-chained
                          audit ledger.
                        </p>
                      )}
                    </div>
                  ))}
                </section>

                <section aria-labelledby={`${baseId}-vault-heading`}>
                  <h2 id={`${baseId}-vault-heading`}>
                    Immutable WORM Document Vault (Preserved Originals)
                  </h2>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={`${baseId}-vault-caption`}
                    className="table-wrapper"
                  >
                    <table
                      className="data-table"
                      style={
                        {
                          '--label-2': '"Category & Version"',
                          '--label-3': '"SHA-256 Chain of Custody"',
                          '--label-4': '"Visibility Scope"',
                          '--label-5': '"Authorized Party Roles"',
                        } as React.CSSProperties
                      }
                    >
                      <caption id={`${baseId}-vault-caption`}>
                        Matter WORM Document Vault &amp; Privilege Boundaries
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Document Title</th>
                          <th scope="col">Category &amp; Version</th>
                          <th scope="col">SHA-256 Chain of Custody</th>
                          <th scope="col">Visibility Scope</th>
                          <th scope="col">Authorized Party Roles</th>
                        </tr>
                      </thead>
                      <tbody>
                        {documents.map((doc) => (
                          <tr key={doc.id}>
                            <th scope="row">
                              <div>{doc.title}</div>
                              <div
                                style={{
                                  fontWeight: 400,
                                  fontSize: '0.85rem',
                                  color: 'var(--text-muted)',
                                }}
                              >
                                {doc.fileName}
                              </div>
                            </th>
                            <td>
                              {doc.category} (v{doc.versionNo})
                            </td>
                            <td>
                              <span className="mono-hash">
                                {doc.sha256.slice(0, 16)}…
                              </span>
                            </td>
                            <td>
                              <span
                                className={
                                  doc.visibilityScope === 'INTERNAL_ONLY'
                                    ? 'badge badge-danger'
                                    : 'badge badge-ok'
                                }
                              >
                                {doc.visibilityScope}
                              </span>
                            </td>
                            <td>
                              {doc.visibilityScope === 'INTERNAL_ONLY'
                                ? 'Firm Staff Only (Privileged)'
                                : doc.visibleToPartyRoles.join(', ')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="card" aria-labelledby={`${baseId}-ob-heading`}>
                  <h2 id={`${baseId}-ob-heading`} style={{ marginTop: 0 }}>
                    Active Human-Verified Obligations &amp; Multi-Channel Reminders
                  </h2>
                  <ul>
                    {verifiedObligations.map((ob) => (
                      <li key={ob.id} style={{ marginBlockEnd: '0.5rem' }}>
                        <strong>{ob.title}</strong> — Due {ob.dueDate} · Channels:{' '}
                        {ob.channels.join(', ')}
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            )}

            {workspaceView === 'PAYMENTS' && (
              <div style={{ display: 'grid', gap: '1.5rem' }}>
                <section aria-labelledby={`${baseId}-pay-heading`}>
                  <h2 id={`${baseId}-pay-heading`}>
                    Milestone-Linked Payment Staging
                  </h2>
                  <div className="grid-cards">
                    {paymentStages.map((st) => {
                      const prereqs = st.prerequisiteMilestoneIds
                        .map((id) => milestoneLookup.get(id))
                        .filter((x): x is NonNullable<typeof x> => Boolean(x));
                      const gate = computePaymentStageGate({
                        currentStatus: st.status,
                        prerequisiteMilestones: prereqs,
                      });
                      return (
                        <div key={st.id} className="card">
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                              marginBlockEnd: '0.5rem',
                            }}
                          >
                            <span
                              className={
                                gate.unlocked
                                  ? 'badge badge-ok'
                                  : 'badge badge-warn'
                              }
                            >
                              {gate.effectiveStatus}
                            </span>
                            <strong>
                              {formatMoney(st.amountMinor, st.currency)}
                            </strong>
                          </div>
                          <h3 style={{ margin: '0.25rem 0 0.5rem', fontSize: '1.05rem' }}>
                            {st.stageName}
                          </h3>
                          <p style={{ margin: '0 0 0.5rem', fontSize: '0.9rem' }}>
                            <strong>Envelope-Encrypted Escrow:</strong>{' '}
                            {st.escrowAccount}
                          </p>
                          <p
                            style={{
                              margin: 0,
                              fontSize: '0.85rem',
                              color: 'var(--text-muted)',
                            }}
                          >
                            {gate.unlocked
                              ? 'All prerequisite legal milestones verified with WORM evidence.'
                              : `Locked until ${gate.blockingMilestoneIds.join(', ')} verified.`}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="card" aria-labelledby={`${baseId}-q-heading`}>
                  <h2 id={`${baseId}-q-heading`} style={{ marginTop: 0 }}>
                    Quarantined External Party Intake Drops
                  </h2>
                  <p style={{ color: 'var(--text-muted)' }}>
                    Files uploaded by Buyers or Surveyors in the Portal never
                    enter the Matter Vault directly; they sit in isolated
                    read-only quarantine until promoted by counsel.
                  </p>
                  {intakeDrops.map((drop) => (
                    <div
                      key={drop.id}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '1rem',
                        padding: '0.875rem',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '0.5rem',
                        marginBlockEnd: '0.75rem',
                      }}
                    >
                      <div>
                        <strong>{drop.title}</strong> ({drop.submittedByRole})
                        <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                          {drop.fileName} · SHA-256:{' '}
                          <span className="mono-hash">
                            {drop.sha256.slice(0, 14)}…
                          </span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        <span
                          className={
                            drop.status === 'PROMOTED_TO_VAULT'
                              ? 'badge badge-ok'
                              : 'badge badge-warn'
                          }
                        >
                          {drop.status}
                        </span>
                        {drop.status === 'QUARANTINED_PENDING_REVIEW' && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => promoteQuarantinedDrop(drop)}
                          >
                            Verify SHA-256 &amp; Promote to WORM Vault
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </section>
              </div>
            )}

            {workspaceView === 'SECURITY_AUDIT' && (
              <div style={{ display: 'grid', gap: '1.5rem' }}>
                <section className="card" aria-labelledby={`${baseId}-ew-heading`}>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '1rem',
                    }}
                  >
                    <h2 id={`${baseId}-ew-heading`} style={{ margin: 0 }}>
                      Conflict-of-Interest Ethical Walls (PostgreSQL RLS Enforced)
                    </h2>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        requestStepUpMfa(
                          'ethical_wall:manage',
                          'Add Conflict Ethical Wall for Chidi Okafor (Associate)',
                          () => {
                            setEthicalWalls((prev) => [
                              ...prev,
                              {
                                id: `ew-${Date.now()}`,
                                excludedLawyer: 'Chidi Okafor (Associate)',
                                reason:
                                  'Prior secondment with vendor lender counsel.',
                                enforcedAt: new Date().toISOString(),
                              },
                            ]);
                            appendAuditRow(
                              'ETHICAL_WALL_ENFORCED (Chidi Okafor)',
                              'WORKSPACE',
                              'funke.aluko@alukolaw.ng',
                            );
                          },
                        )
                      }
                    >
                      Enforce New Ethical Wall (MFA Step-Up)
                    </button>
                  </div>
                  <ul>
                    {ethicalWalls.map((w) => (
                      <li key={w.id} style={{ marginBlockStart: '0.75rem' }}>
                        <strong>{w.excludedLawyer}</strong> — {w.reason}
                      </li>
                    ))}
                  </ul>
                </section>

                <section aria-labelledby={`${baseId}-audit-heading`}>
                  <h2 id={`${baseId}-audit-heading`}>
                    Tamper-Evident HMAC-SHA256 Audit Ledger
                  </h2>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={`${baseId}-audit-caption`}
                    className="table-wrapper"
                  >
                    <table
                      className="data-table"
                      style={
                        {
                          '--label-2': '"Action"',
                          '--label-3': '"Actor & Mode"',
                          '--label-4': '"Prev -> Entry HMAC"',
                          '--label-5': '"Evidence SHA-256"',
                        } as React.CSSProperties
                      }
                    >
                      <caption id={`${baseId}-audit-caption`}>
                        Append-Only Cryptographic Chain of Custody &amp; Activity Log
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Seq</th>
                          <th scope="col">Action</th>
                          <th scope="col">Actor &amp; Mode</th>
                          <th scope="col">Prev &rarr; Entry HMAC</th>
                          <th scope="col">Evidence SHA-256</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditChain.map((row) => (
                          <tr key={row.seqNo}>
                            <th scope="row">#{row.seqNo}</th>
                            <td>
                              <code>{row.action}</code>
                            </td>
                            <td>
                              {row.actor} ({row.actorMode})
                            </td>
                            <td>
                              <span className="mono-hash">
                                {row.prevHashShort} &rarr; {row.entryHashShort}
                              </span>
                            </td>
                            <td>
                              {row.evidenceShaShort ? (
                                <span className="mono-hash">
                                  {row.evidenceShaShort}…
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {workspaceView === 'MODULES' && (
              <section className="card" aria-labelledby={`${baseId}-mod-heading`}>
                <h2 id={`${baseId}-mod-heading`} style={{ marginTop: 0 }}>
                  Shared Core + Four Specialised Modules (Zero-Migration Upsell)
                </h2>
                <p style={{ color: 'var(--text-muted)' }}>
                  Switching on additional modules immediately unlocks workflows
                  over existing Matters, Parties, and WORM Vault documents.
                </p>

                <div className="grid-cards">
                  {(
                    [
                      [
                        'PROPERTY',
                        'LegalOS Property',
                        'Conveyancing, title searches, multi-party visibility & milestone payment staging.',
                      ],
                      [
                        'CONTRACTS',
                        'LegalOS Contracts',
                        'Templates, AI-extracted key terms, renewal alerts & active obligations.',
                      ],
                      [
                        'COMPLIANCE',
                        'LegalOS Compliance',
                        'CAC annual returns, board minutes, director registers & licence tracking.',
                      ],
                      [
                        'LITIGATION',
                        'LegalOS Litigation',
                        'Chronological evidence timelines, exhibit indexes & paginated PDF court bundles.',
                      ],
                    ] as const
                  ).map(([code, name, desc]) => {
                    const active = enabledModules.includes(code);
                    return (
                      <div key={code} className="card">
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            marginBlockEnd: '0.5rem',
                          }}
                        >
                          <strong>{name}</strong>
                          <span
                            className={
                              active ? 'badge badge-ok' : 'badge badge-neutral'
                            }
                          >
                            {active ? 'ENABLED' : 'AVAILABLE'}
                          </span>
                        </div>
                        <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)' }}>
                          {desc}
                        </p>
                        {!active && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => {
                              setEnabledModules((prev) => [...prev, code]);
                              appendAuditRow(
                                `MODULE_ENABLED (${code})`,
                                'WORKSPACE',
                                'funke.aluko@alukolaw.ng',
                              );
                              setPoliteAnnouncement(`${name} enabled on workspace.`);
                            }}
                          >
                            Switch On {name}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                <h3>Active Cross-Module Matter Handoffs</h3>
                <ul>
                  {crossModuleLinks.map((lnk, i) => (
                    <li key={i}>
                      <strong>{lnk.linkType}:</strong> {lnk.from} &rarr; {lnk.to}
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setCrossModuleLinks((prev) => [
                      ...prev,
                      {
                        from: 'LOS-NG-2026-014 (Ikoyi Acquisition — Property)',
                        to: `LOS-NG-2026-0${prev.length + 52} (Post-Completion Tenancy & Service Charge Agreement — Contracts)`,
                        linkType: 'PROPERTY_TO_CONTRACTS',
                      },
                    ]);
                    appendAuditRow(
                      'CROSS_MODULE_HANDOFF_CREATED (PROPERTY_TO_CONTRACTS)',
                      'WORKSPACE',
                      'funke.aluko@alukolaw.ng',
                    );
                  }}
                >
                  Handoff Completed Property Deal &rarr; LegalOS Contracts
                </button>
              </section>
            )}
          </>
        ) : (
          /* ================================================================
             UNIFIED CLIENT & MULTI-PARTY PORTAL ("ONE CLIENT, ONE PORTAL")
             ================================================================ */
          <div style={{ display: 'grid', gap: '1.5rem' }}>
            <div>
              <h1
                id="main-heading"
                tabIndex={-1}
                style={{ margin: '0 0 0.35rem', fontSize: '1.65rem' }}
              >
                Unified Client Portal — Adaeze Nwosu (Single Login Across Firms)
              </h1>
              <p style={{ margin: 0, color: 'var(--text-muted)' }}>
                Read-only, zero-trust view of authorized transactions, contracts,
                and corporate filings across every law firm shared with{' '}
                <code>adaeze.nwosu@investor.ng</code>.
              </p>
            </div>

            <div className="grid-cards">
              <div className="card">
                <span className="badge badge-ok">Aluko &amp; Partners LP</span>
                <h2 style={{ fontSize: '1.1rem', margin: '0.5rem 0 0.25rem' }}>
                  Plot 14 Banana Island Waterfront Acquisition
                </h2>
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.9rem', color: 'var(--text-muted)' }}>
                  LegalOS Property · Ref: LOS-NG-2026-014
                </p>
                <button
                  type="button"
                  className={
                    selectedPortalMatter === 'M-PROP-IKOYI'
                      ? 'btn'
                      : 'btn btn-secondary'
                  }
                  onClick={() => setSelectedPortalMatter('M-PROP-IKOYI')}
                >
                  Inspect Property Deal
                </button>
              </div>

              <div className="card">
                <span className="badge badge-neutral">
                  Vanguard Corporate Secretaries Ltd
                </span>
                <h2 style={{ fontSize: '1.1rem', margin: '0.5rem 0 0.25rem' }}>
                  Nwosu Holdings Ltd — 2026 CAC Annual Returns &amp; Commercial Lease
                </h2>
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.9rem', color: 'var(--text-muted)' }}>
                  LegalOS Compliance &amp; Contracts · Ref: VCS-CAC-2026-089
                </p>
                <button
                  type="button"
                  className={
                    selectedPortalMatter === 'M-COMP-VANGUARD'
                      ? 'btn'
                      : 'btn btn-secondary'
                  }
                  onClick={() => setSelectedPortalMatter('M-COMP-VANGUARD')}
                >
                  Inspect Corporate Filings
                </button>
              </div>
            </div>

            {selectedPortalMatter === 'M-PROP-IKOYI' ? (
              <>
                <fieldset className="card">
                  <legend style={{ fontWeight: 700, paddingInline: '0.35rem' }}>
                    Preview Multi-Party Access Lens (PostgreSQL RLS Party Role Filter)
                  </legend>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '1.25rem',
                      alignItems: 'center',
                    }}
                  >
                    {(
                      [
                        ['BUYER', 'Buyer / Investor (Sees Title, Searches & Payment Stages)'],
                        ['SURVEYOR', 'Surveyor (Sees Survey Charting Only — Zero Financial Access)'],
                        ['AGENT', 'Transaction Agent (Sees Survey & Consent Status Only)'],
                      ] as const
                    ).map(([role, label]) => {
                      const id = `${baseId}-role-${role}`;
                      return (
                        <div
                          key={role}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                          }}
                        >
                          <input
                            type="radio"
                            id={id}
                            name="portal-party-lens"
                            value={role}
                            checked={portalPartyRole === role}
                            onChange={() => setPortalPartyRole(role)}
                          />
                          <label htmlFor={id}>{label}</label>
                        </div>
                      );
                    })}
                  </div>
                </fieldset>

                <section className="card" aria-labelledby={`${baseId}-p-ms`}>
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '1rem',
                    }}
                  >
                    <h2 id={`${baseId}-p-ms`} style={{ margin: 0 }}>
                      Verified Milestones &amp; Searches Visible to {portalPartyRole}
                    </h2>
                    {(portalPartyRole === 'BUYER' ||
                      portalPartyRole === 'SURVEYOR') && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setIntakeError(null);
                          intakeDialogRef.current?.showModal();
                        }}
                      >
                        Submit Receipt / Survey Plan to Quarantine
                      </button>
                    )}
                  </div>

                  <ul>
                    {portalVisibleMilestones.map((ms) => (
                      <li key={ms.id} style={{ marginBlockStart: '0.6rem' }}>
                        <strong>{ms.title}</strong> —{' '}
                        <span
                          className={
                            ms.status === 'VERIFIED'
                              ? 'badge badge-ok'
                              : 'badge badge-warn'
                          }
                        >
                          {ms.status}
                        </span>{' '}
                        {ms.evidenceSha256 && (
                          <span className="mono-hash">
                            Proof SHA-256: {ms.evidenceSha256}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>

                  <h3>Due Diligence Checklist ({portalVisibleDueDiligence.length} items shared with {portalPartyRole})</h3>
                  <ul>
                    {portalVisibleDueDiligence.map((dd) => (
                      <li key={dd.id} style={{ marginBlockStart: '0.4rem' }}>
                        <strong>{dd.code}:</strong> {dd.title} —{' '}
                        <code>{dd.status}</code>
                      </li>
                    ))}
                  </ul>
                </section>

                <section className="card" aria-labelledby={`${baseId}-p-pay`}>
                  <h2 id={`${baseId}-p-pay`} style={{ marginTop: 0 }}>
                    Milestone-Gated Payment Staging ({portalPartyRole} View)
                  </h2>
                  {portalVisibleStages.length === 0 ? (
                    <p style={{ margin: 0, color: 'var(--text-muted)' }}>
                      Zero-Trust Party Isolation: Financial tranches and escrow
                      accounts are hidden from the <code>{portalPartyRole}</code>{' '}
                      role.
                    </p>
                  ) : (
                    <div className="grid-cards">
                      {portalVisibleStages.map((st) => {
                        const prereqs = st.prerequisiteMilestoneIds
                          .map((id) => milestoneLookup.get(id))
                          .filter((x): x is NonNullable<typeof x> => Boolean(x));
                        const gate = computePaymentStageGate({
                          currentStatus: st.status,
                          prerequisiteMilestones: prereqs,
                        });
                        return (
                          <div key={st.id} className="card">
                            <span
                              className={
                                gate.unlocked
                                  ? 'badge badge-ok'
                                  : 'badge badge-warn'
                              }
                            >
                              {gate.effectiveStatus}
                            </span>
                            <h3 style={{ fontSize: '1rem' }}>{st.stageName}</h3>
                            <p style={{ fontWeight: 700 }}>
                              {formatMoney(st.amountMinor, st.currency)}
                            </p>
                            {gate.unlocked ? (
                              <p style={{ fontSize: '0.88rem', margin: 0 }}>
                                <strong>Verified Escrow Instructions:</strong>{' '}
                                {st.escrowAccount}
                              </p>
                            ) : (
                              <p
                                style={{
                                  fontSize: '0.88rem',
                                  margin: 0,
                                  color: 'var(--warn-text)',
                                }}
                              >
                                Escrow account details remain encrypted until
                                prerequisite legal searches are verified.
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                <section className="card" aria-labelledby={`${baseId}-p-docs`}>
                  <h2 id={`${baseId}-p-docs`} style={{ marginTop: 0 }}>
                    Shared Read-Only Documents ({portalVisibleDocs.length} visible;
                    internal privileged memos excluded)
                  </h2>
                  <ul>
                    {portalVisibleDocs.map((d) => (
                      <li key={d.id} style={{ marginBlockStart: '0.5rem' }}>
                        <strong>{d.title}</strong> ({d.fileName}) ·{' '}
                        <span className="mono-hash">
                          SHA-256: {d.sha256.slice(0, 14)}…
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              </>
            ) : (
              <section className="card">
                <h2 style={{ marginTop: 0 }}>
                  Vanguard Corporate Secretaries Ltd — Nwosu Holdings Ltd (RC-1402918)
                </h2>
                <p>
                  Demonstrating <strong>One Client, One Portal</strong>: your
                  single LegalOS login displays corporate compliance filings at a
                  separate firm while keeping both firms&apos; databases strictly
                  isolated via PostgreSQL RLS.
                </p>
                <ul>
                  <li>
                    <strong>2026 CAC Annual Return Filing:</strong>{' '}
                    <span className="badge badge-ok">VERIFIED</span> (Receipt
                    SHA-256: <span className="mono-hash">8f14e45fceea…</span>)
                  </li>
                  <li>
                    <strong>Victoria Island Office Lease Renewal Notice:</strong>{' '}
                    <span className="badge badge-warn">DUE 2027-02-01</span>
                  </li>
                </ul>
              </section>
            )}
          </div>
        )}
      </main>

      <footer style={{ padding: '1.5rem', borderBlockStart: '1px solid var(--border-subtle)' }}>
        <div className="footer-inner" style={{ fontSize: '0.875rem', color: 'var(--text-muted)' }}>
          LegalOS High-Assurance Platform · PostgreSQL Row-Level Security ·
          AES-256-GCM Per-Tenant Envelope Encryption · WORM Chain of Custody
        </div>
      </footer>

      {/* Native Modal Dialog 1: MFA Step-Up Verification (no role="dialog" or aria-modal per modern-web-guidance) */}
      <dialog
        ref={stepUpDialogRef}
        aria-labelledby={`${baseId}-stepup-title`}
      >
        <div className="dialog-inner">
          <h1
            id={`${baseId}-stepup-title`}
            style={{ margin: '0 0 0.5rem', fontSize: '1.3rem' }}
          >
            High-Assurance TOTP MFA Step-Up Required
          </h1>
          <p style={{ margin: '0 0 1rem', color: 'var(--text-muted)' }}>
            Action: <strong>{pendingStepUpAction?.label}</strong>
          </p>

          <form onSubmit={handleStepUpSubmit} noValidate>
            <div className="field">
              <label htmlFor={`${baseId}-totp-code`}>
                6-Digit Authenticator Code <span aria-hidden="true">*</span>
              </label>
              <span id={`${baseId}-totp-hint`} className="hint">
                Enter your RFC 6238 authenticator code (enter any 6 digits such
                as 246810 in interactive preview).
              </span>
              <input
                id={`${baseId}-totp-code`}
                name="totpCode"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                pattern="\d{6}"
                maxLength={6}
                required
                autoFocus
                aria-invalid={totpError ? 'true' : undefined}
                aria-describedby={
                  totpError
                    ? `${baseId}-totp-hint ${baseId}-totp-err`
                    : `${baseId}-totp-hint`
                }
                value={totpInput}
                onChange={(e) => {
                  setTotpInput(e.target.value);
                  if (totpError) setTotpError(null);
                }}
              />
              {totpError && (
                <span
                  id={`${baseId}-totp-err`}
                  style={{ color: 'var(--danger-text)', fontWeight: 600 }}
                >
                  {totpError}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => stepUpDialogRef.current?.close('cancel')}
              >
                Cancel
              </button>
              <button type="submit" className="btn">
                Verify MFA &amp; Sign Audit Proof
              </button>
            </div>
          </form>
        </div>
      </dialog>

      {/* Native Modal Dialog 2: Quarantined Portal Evidence Intake Drop */}
      <dialog
        ref={intakeDialogRef}
        aria-labelledby={`${baseId}-intake-title`}
      >
        <div className="dialog-inner">
          <h1
            id={`${baseId}-intake-title`}
            style={{ margin: '0 0 0.5rem', fontSize: '1.3rem' }}
          >
            Submit Evidence to Lawyer Quarantine Queue
          </h1>
          <p style={{ margin: '0 0 1rem', color: 'var(--text-muted)' }}>
            Uploaded files are SHA-256 fingerprinted, scanned against active
            script signatures, and held outside the Matter Vault until verified
            by counsel.
          </p>

          <form onSubmit={handlePortalIntakeSubmit} noValidate>
            <div className="field">
              <label htmlFor={`${baseId}-intake-doc-title`}>
                Submission Title <span aria-hidden="true">*</span>
              </label>
              <input
                id={`${baseId}-intake-doc-title`}
                name="title"
                type="text"
                required
                autoFocus
                value={intakeTitle}
                aria-invalid={intakeError ? 'true' : undefined}
                aria-describedby={
                  intakeError ? `${baseId}-intake-err` : undefined
                }
                onChange={(e) => {
                  setIntakeTitle(e.target.value);
                  if (intakeError) setIntakeError(null);
                }}
              />
            </div>

            <div className="field">
              <label htmlFor={`${baseId}-intake-filename`}>
                Document File Name (PDF / DOCX / PNG) <span aria-hidden="true">*</span>
              </label>
              <input
                id={`${baseId}-intake-filename`}
                name="fileName"
                type="text"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={intakeFileName}
                onChange={(e) => {
                  setIntakeFileName(e.target.value);
                  if (intakeError) setIntakeError(null);
                }}
              />
              {intakeError && (
                <span
                  id={`${baseId}-intake-err`}
                  style={{ color: 'var(--danger-text)', fontWeight: 600 }}
                >
                  {intakeError}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => intakeDialogRef.current?.close('cancel')}
              >
                Cancel
              </button>
              <button type="submit" className="btn">
                Upload to Quarantine
              </button>
            </div>
          </form>
        </div>
      </dialog>
    </>
  );
}
