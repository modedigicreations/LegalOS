import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canExternalPartyViewItem,
  computePaymentStageGate,
  hasStaffPermission,
  isAiExtractionHumanVerified,
  requiresMfaStepUp,
  CreateObligationSchema,
  FEE_STATUS_TRANSITIONS,
  RecordFeeEntrySchema,
  computeTimeFeeMinor,
  extractTemplatePlaceholders,
  renderContractTemplate,
} from './index.js';

describe('@legalos/contracts security & guardrail invariants', () => {
  it('blocks unverified AI extractions from reliance or portal exposure', () => {
    assert.equal(isAiExtractionHumanVerified('PENDING_REVIEW'), false);
    assert.equal(isAiExtractionHumanVerified('REJECTED'), false);
    assert.equal(isAiExtractionHumanVerified('VERIFIED'), true);
    assert.equal(isAiExtractionHumanVerified('EDITED_AND_VERIFIED'), true);
  });

  it('enforces default-deny privilege visibility for external parties', () => {
    assert.equal(
      canExternalPartyViewItem({
        visibilityScope: 'INTERNAL_ONLY',
        allowedPartyRoles: ['BUYER', 'CLIENT'],
        viewerPartyRole: 'BUYER',
      }),
      false,
    );

    assert.equal(
      canExternalPartyViewItem({
        visibilityScope: 'SELECTED_PARTY_ROLES',
        allowedPartyRoles: ['BUYER', 'SURVEYOR'],
        viewerPartyRole: 'AGENT',
      }),
      false,
    );

    assert.equal(
      canExternalPartyViewItem({
        visibilityScope: 'SELECTED_PARTY_ROLES',
        allowedPartyRoles: ['BUYER', 'SURVEYOR'],
        viewerPartyRole: 'SURVEYOR',
      }),
      true,
    );
  });

  it('locks payment stages until every prerequisite legal milestone is VERIFIED', () => {
    const locked = computePaymentStageGate({
      currentStatus: 'LOCKED_PENDING_MILESTONES',
      prerequisiteMilestones: [
        { id: 'm1', status: 'VERIFIED', evidenceDocumentVersionId: 'doc-1' },
        { id: 'm2', status: 'IN_PROGRESS', evidenceDocumentVersionId: null },
      ],
    });
    assert.equal(locked.unlocked, false);
    assert.equal(locked.effectiveStatus, 'LOCKED_PENDING_MILESTONES');
    assert.deepEqual(locked.blockingMilestoneIds, ['m2']);

    const ready = computePaymentStageGate({
      currentStatus: 'LOCKED_PENDING_MILESTONES',
      prerequisiteMilestones: [
        { id: 'm1', status: 'VERIFIED', evidenceDocumentVersionId: 'doc-1' },
        { id: 'm2', status: 'VERIFIED', evidenceDocumentVersionId: 'doc-2' },
      ],
    });
    assert.equal(ready.unlocked, true);
    assert.equal(ready.effectiveStatus, 'READY_FOR_PAYMENT');
  });

  it('enforces least-privilege staff permissions and step-up MFA gates', () => {
    assert.equal(hasStaffPermission('PARALEGAL', 'ai:review_verify'), false);
    assert.equal(hasStaffPermission('PARALEGAL', 'ethical_wall:manage'), false);
    assert.equal(hasStaffPermission('LAWYER', 'ai:review_verify'), true);
    assert.equal(hasStaffPermission('PARTNER', 'ethical_wall:manage'), true);
    assert.equal(requiresMfaStepUp('milestone:verify'), true);
    assert.equal(requiresMfaStepUp('matter:read'), false);
  });
});

describe('fees and obligations', () => {
  it('computes time value in minor units, rounded', () => {
    assert.equal(computeTimeFeeMinor(90, 5_000_000), 7_500_000);
    assert.equal(computeTimeFeeMinor(7, 100), 12); // 11.67 -> 12
    assert.equal(computeTimeFeeMinor(1, 0), 0);
  });

  it('treats PAID and WRITTEN_OFF as final', () => {
    assert.deepEqual(FEE_STATUS_TRANSITIONS.PAID, []);
    assert.deepEqual(FEE_STATUS_TRANSITIONS.WRITTEN_OFF, []);
    assert.ok(FEE_STATUS_TRANSITIONS.INVOICED.includes('UNBILLED'));
  });

  it('sorts and de-duplicates reminder offsets and validates fee entries', () => {
    const ob = CreateObligationSchema.parse({
      title: 'Renew lease',
      obligationType: 'RENEWAL',
      dueDateIso: '2027-03-01',
      reminderOffsetsDays: [1, 30, 7, 30],
    });
    assert.deepEqual(ob.reminderOffsetsDays, [30, 7, 1]);
    assert.equal(
      RecordFeeEntrySchema.safeParse({ entryType: 'TIME', description: 'Call', workDate: '2026-12-01', minutes: 0, hourlyRateMinor: 1 }).success,
      false,
    );
  });
});

describe('contract templates', () => {
  it('finds placeholders once each and fills them', () => {
    const body = 'Between {{ client }} and {{counterparty_name}}; {{client}} pays {{fee}}.';
    assert.deepEqual(extractTemplatePlaceholders(body), ['client', 'counterparty_name', 'fee']);
    assert.equal(
      renderContractTemplate(body, { client: 'A Ltd', counterparty_name: 'B Ltd', fee: 'NGN 5' }),
      'Between A Ltd and B Ltd; A Ltd pays NGN 5.',
    );
  });

  it('lists every missing or blank value', () => {
    assert.throws(
      () => renderContractTemplate('{{a}} {{b}} {{c}}', { a: 'x', b: '  ' }),
      /MISSING_TEMPLATE_VALUES: b, c/,
    );
  });
});
