import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  COURT_RULES,
  RecordHearingOutcomeSchema,
  addCalendarMonths,
  computeCourtDeadline,
  easterSunday,
  fixedNigerianHolidays,
  rulesForCourt,
} from './index.js';

describe('court calendar', () => {
  it('computes Easter and the Easter holidays', () => {
    assert.equal(easterSunday(2025), '2025-04-20');
    assert.equal(easterSunday(2026), '2026-04-05');
    assert.equal(easterSunday(2027), '2027-03-28');
    const h = fixedNigerianHolidays(2026).map((x) => x.date);
    assert.ok(h.includes('2026-04-03') && h.includes('2026-04-06'), 'Good Friday and Easter Monday 2026');
  });

  it('adds months and clamps to month end', () => {
    assert.equal(addCalendarMonths('2026-01-31', 1), '2026-02-28');
    assert.equal(addCalendarMonths('2028-01-31', 1), '2028-02-29');
    assert.equal(addCalendarMonths('2026-11-30', 3), '2027-02-28');
  });

  it('does not count the start day and rolls a weekend end to Monday', () => {
    // 42 days after Wed 2026-01-07 is Wed 2026-02-18.
    assert.equal(computeCourtDeadline('2026-01-07', 42, 'DAYS').dueDate, '2026-02-18');
    // 14 days after Fri 2026-01-02 is Fri 2026-01-16; 15 days lands on Saturday → Monday.
    const r = computeCourtDeadline('2026-01-02', 15, 'DAYS');
    assert.equal(r.dueDate, '2026-01-19');
    assert.ok(r.explanation.some((l) => l.includes('Saturday')));
  });

  it('rolls past public holidays, including firm-declared ones', () => {
    // 7 days after 2026-12-18 is Fri 2026-12-25 (Christmas) → Sat → Sun → Mon 28.
    assert.equal(computeCourtDeadline('2026-12-18', 7, 'DAYS').dueDate, '2026-12-28');
    const cal = { extra: [{ date: '2026-12-28', name: 'Declared holiday', kind: 'HOLIDAY' as const }] };
    assert.equal(computeCourtDeadline('2026-12-18', 7, 'DAYS', cal).dueDate, '2026-12-29');
  });

  it('skips non-working days inside short periods', () => {
    // 5 working days after Thu 2026-04-02: skip Good Friday, weekend, Easter Monday → 7,8,9,10,13.
    assert.equal(computeCourtDeadline('2026-04-02', 5, 'DAYS').dueDate, '2026-04-13');
  });

  it('warns when the due date falls in a vacation', () => {
    const cal = { extra: [{ date: '2026-08-04', name: 'Annual vacation', kind: 'VACATION' as const }] };
    const r = computeCourtDeadline('2026-07-21', 14, 'DAYS', cal);
    assert.equal(r.dueDate, '2026-08-04');
    assert.match(r.vacationWarning ?? '', /vacation/);
  });

  it('appeal periods come from statute; every rule has a source', () => {
    for (const r of COURT_RULES) assert.ok(r.source.length > 5, r.id);
    const lagos = rulesForCourt('LAGOS_HC').map((r) => r.id);
    assert.ok(lagos.includes('APPEAL_COA_FINAL') && lagos.includes('LAGOS_DEFENCE'));
    assert.equal(COURT_RULES.find((r) => r.id === 'APPEAL_COA_FINAL')!.basis, 'STATUTE');
  });

  it('an adjournment needs the next date', () => {
    assert.equal(RecordHearingOutcomeSchema.safeParse({ outcome: 'ADJOURNED' }).success, false);
    assert.equal(
      RecordHearingOutcomeSchema.safeParse({ outcome: 'ADJOURNED', nextHearing: { date: '2027-01-12', purpose: 'HEARING' } }).success,
      true,
    );
    assert.equal(
      RecordHearingOutcomeSchema.safeParse({ outcome: 'JUDGMENT_DELIVERED', nextHearing: { date: '2027-01-12', purpose: 'HEARING' } }).success,
      false,
    );
  });
});
