import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddCacPersonSchema,
  CreateCacEntitySchema,
  addMonthsToIso,
  anniversaryIn,
  firstAnnualReturnYear,
  nextAgmDue,
} from './cac.js';

test('date rules for returns and AGMs', () => {
  assert.equal(anniversaryIn('2020-02-29', 2027), '2027-02-28');
  assert.equal(anniversaryIn('2020-02-29', 2028), '2028-02-29');
  assert.equal(firstAnnualReturnYear('2025-06-10'), 2026);
  assert.equal(nextAgmDue('2025-06-10', null), '2026-12-10');
  assert.equal(nextAgmDue('2025-06-10', '2026-11-30'), '2028-02-29');
  assert.equal(addMonthsToIso('2026-01-31', 1), '2026-02-28');
});

test('entity and person input rules', () => {
  const e = CreateCacEntitySchema.parse({
    entityType: 'PRIVATE_COMPANY',
    name: 'Okoro Farms Ltd',
    registrationNumber: 'rc 1234567',
    registeredOn: '2019-03-04',
    registeredAddress: '12 Allen Avenue, Ikeja',
  });
  assert.equal(e.registrationNumber, '1234567');
  assert.equal(CreateCacEntitySchema.safeParse({ ...e, registrationNumber: 'RC12A' }).success, false);
  assert.equal(AddCacPersonSchema.safeParse({ role: 'SHAREHOLDER', fullName: 'Ada Okoro', appointedOn: '2020-01-01' }).success, false);
  assert.equal(AddCacPersonSchema.safeParse({ role: 'PSC', fullName: 'Ada Okoro', appointedOn: '2020-01-01' }).success, false);
  assert.equal(AddCacPersonSchema.safeParse({ role: 'DIRECTOR', fullName: 'Ada Okoro', appointedOn: '2020-01-01' }).success, true);
});
