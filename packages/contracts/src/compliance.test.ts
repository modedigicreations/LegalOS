import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecordCddSchema, isAdverse, matchName, nameTokens } from './compliance.js';

test('name matching ignores titles and company words, tolerates slips', () => {
  assert.deepEqual(nameTokens('Chief (Dr.) Emeka Okoro'), ['emeka', 'okoro']);
  assert.equal(matchName('Lekki Estates Ltd', 'LEKKI ESTATES LIMITED'), 'EXACT');
  assert.equal(matchName('Okoro Emeka', 'Chief Emeka Okoro'), 'EXACT');
  assert.equal(matchName('Emeka Okorro', 'Emeka Okoro'), 'STRONG');
  assert.equal(matchName('Dangote Cement', 'Dangote Cement Plc Nigeria'), 'EXACT');
  assert.equal(matchName('Ada Okoro', 'Emeka Okoro'), 'POSSIBLE');
  assert.equal(matchName('Lekki Estates', 'Ikoyi Holdings'), null);
  assert.equal(matchName('Ltd', 'Limited'), null);
});

test('adverse hits and due diligence rules', () => {
  assert.equal(isAdverse('OTHER_SIDE', 'PARTY_CLIENT'), true);
  assert.equal(isAdverse('CLIENT', 'COURT_OTHER_SIDE'), true);
  assert.equal(isAdverse('CLIENT', 'PARTY_CLIENT'), false);
  const base = { clientType: 'INDIVIDUAL', idType: 'NIN', idNumberLast4: '4821', verifiedOn: '2026-12-01', risk: 'LOW' } as const;
  assert.equal(RecordCddSchema.safeParse(base).success, true);
  assert.equal(RecordCddSchema.safeParse({ ...base, pep: true, pepNote: 'Former commissioner' }).success, false, 'PEP must be high risk');
  assert.equal(RecordCddSchema.safeParse({ ...base, risk: 'HIGH' }).success, false, 'source of funds');
  assert.equal(RecordCddSchema.safeParse({ ...base, clientType: 'COMPANY', idType: 'CAC_CERTIFICATE' }).success, false, 'owners');
  assert.equal(RecordCddSchema.safeParse({ ...base, idNumberLast4: '12345678901' }).success, false, 'no full ID numbers');
});
