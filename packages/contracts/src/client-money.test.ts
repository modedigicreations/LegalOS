import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RequestPayoutSchema, formatMinor, hasStaffPermission } from './index.js';

describe('client money', () => {
  it('formats kobo as naira', () => {
    assert.equal(formatMinor(4_500_000_000, 'NGN'), '₦45,000,000.00');
    assert.equal(formatMinor(-5_000, 'NGN'), '-₦50.00');
    assert.equal(formatMinor(1, 'USD'), '$0.01');
  });

  it('only accepts positive whole-kobo payouts of a known kind', () => {
    const base = {
      entryType: 'PAYMENT',
      bankAccountId: '00000000-0000-4000-8000-000000000000',
      amountMinor: 100,
      entryDate: '2026-12-07',
      counterparty: 'Lekki Estates',
      purpose: 'Purchase price',
    };
    assert.equal(RequestPayoutSchema.safeParse(base).success, true);
    assert.equal(RequestPayoutSchema.safeParse({ ...base, amountMinor: 0 }).success, false);
    assert.equal(RequestPayoutSchema.safeParse({ ...base, amountMinor: 1.5 }).success, false);
    assert.equal(RequestPayoutSchema.safeParse({ ...base, entryType: 'RECEIPT' }).success, false);
  });

  it('paralegals record but never approve', () => {
    assert.equal(hasStaffPermission('PARALEGAL', 'client_money:record'), true);
    assert.equal(hasStaffPermission('PARALEGAL', 'client_money:approve'), false);
    assert.equal(hasStaffPermission('PARTNER', 'client_money:approve'), true);
    assert.equal(hasStaffPermission('MANAGING_PARTNER', 'client_money:approve'), true);
  });
});
