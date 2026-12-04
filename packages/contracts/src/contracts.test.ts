import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canExternalPartyViewItem,
  computePaymentStageGate,
  hasStaffPermission,
  isAiExtractionHumanVerified,
  requiresMfaStepUp,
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
