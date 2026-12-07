import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeFeeNoteTotals, computeScaleFee, feeNotePosition, formatFeeNoteNumber } from './index.js';

const opts = { vatRegistered: true, vatRateBp: 750, whtRateBp: 1000 } as const;

describe('fee notes', () => {
  it('charges VAT on fees only and rounds half up', () => {
    const t = computeFeeNoteTotals(
      [
        { kind: 'FEE', amountMinor: 1_000_001 },
        { kind: 'DISBURSEMENT', amountMinor: 5_000 },
      ],
      { ...opts, billToType: 'INDIVIDUAL' },
    );
    assert.equal(t.vatMinor, 75_000); // 75,000.075 → 75,000
    assert.equal(t.totalMinor, 1_000_001 + 5_000 + 75_000);
    assert.equal(t.whtMinor, 0);
    assert.equal(computeFeeNoteTotals([{ kind: 'FEE', amountMinor: 2 }], { ...opts, billToType: 'INDIVIDUAL' }).vatMinor, 0);
    assert.equal(computeFeeNoteTotals([{ kind: 'FEE', amountMinor: 20 }], { ...opts, billToType: 'INDIVIDUAL' }).vatMinor, 2); // 1.5 → 2
  });

  it('no VAT when the firm is not registered; companies deduct WHT on fees', () => {
    const t = computeFeeNoteTotals(
      [
        { kind: 'FEE', amountMinor: 100_000 },
        { kind: 'DISBURSEMENT', amountMinor: 10_000 },
      ],
      { ...opts, vatRegistered: false, billToType: 'COMPANY' },
    );
    assert.equal(t.vatMinor, 0);
    assert.equal(t.whtMinor, 10_000);
    assert.equal(t.cashDueMinor, 100_000);
  });

  it('tracks cash and WHT credit separately', () => {
    const note = { totalMinor: 1_125_000, whtMinor: 100_000 };
    assert.equal(feeNotePosition(note, 0, 0).status, 'ISSUED');
    assert.equal(feeNotePosition(note, 500_000, 0).status, 'PART_PAID');
    const awaiting = feeNotePosition(note, 1_025_000, 0);
    assert.equal(awaiting.status, 'AWAITING_WHT_CREDIT');
    assert.equal(awaiting.cashOutstandingMinor, 0);
    assert.equal(feeNotePosition(note, 1_025_000, 100_000).status, 'PAID');
  });

  it('numbers and scale fees', () => {
    assert.equal(formatFeeNoteNumber('FN/', 2026, 7), 'FN/2026/0007');
    assert.equal(computeScaleFee(450_000_000_00, { rateBp: 500, minimumMinor: 0 }), 22_500_000_00);
    assert.equal(computeScaleFee(100_00, { rateBp: 500, minimumMinor: 50_000_00 }), 50_000_00);
  });
});
