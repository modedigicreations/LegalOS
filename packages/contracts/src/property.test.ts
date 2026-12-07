import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecordCompletionStepSchema, addDaysIso, completionProgress, currentCompletionStep } from './property.js';

test('current step skips done and not-needed steps', () => {
  assert.equal(currentCompletionStep({}), 'OFFER_ACCEPTED');
  assert.equal(currentCompletionStep({ OFFER_ACCEPTED: 'DONE', SEARCHES_DONE: 'NOT_NEEDED' }), 'CONTRACT_SIGNED');
  const all = Object.fromEntries(
    ['OFFER_ACCEPTED', 'SEARCHES_DONE', 'CONTRACT_SIGNED', 'PRICE_PAID', 'DEED_EXECUTED', 'DEED_STAMPED', 'CONSENT_APPLIED', 'CONSENT_GRANTED', 'REGISTERED', 'POSSESSION'].map((c) => [c, 'DONE']),
  );
  assert.equal(currentCompletionStep(all), null);
  assert.deepEqual(completionProgress({ OFFER_ACCEPTED: 'DONE', CONSENT_APPLIED: 'NOT_NEEDED', CONSENT_GRANTED: 'NOT_NEEDED' }), { done: 1, applicable: 8 });
});

test('step input rules and date arithmetic', () => {
  assert.equal(RecordCompletionStepSchema.safeParse({ status: 'DONE' }).success, false);
  assert.equal(RecordCompletionStepSchema.safeParse({ status: 'NOT_NEEDED' }).success, false);
  assert.equal(RecordCompletionStepSchema.safeParse({ status: 'NOT_NEEDED', note: 'Primary allocation from the state' }).success, true);
  assert.equal(addDaysIso('2026-12-15', 30), '2027-01-14');
});
