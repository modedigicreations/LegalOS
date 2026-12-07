import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CertificateInputSchema, renderCertificate } from './evidence.js';

const base = {
  documentVersionIds: ['3f1c2b9e-7a44-4c1e-9d2a-0b5e6f7a8c9d'],
  signatoryName: 'Adaeze Okonkwo',
  signatoryPosition: 'Head of Operations, Zenith Holdings Ltd',
  activities: 'the business of Zenith Holdings Ltd, including its email correspondence',
  periodFrom: '2026-01-01',
  periodTo: '2026-06-30',
  devices: 'Dell Latitude 5420 laptop and HP LaserJet Pro M404 printer',
  manner: 'The email was opened in Microsoft Outlook on the laptop and printed on the printer.',
  operatedProperly: true,
  place: 'Lagos',
};

describe('s.84 certificate', () => {
  it('covers every condition in s.84(2) and identifies the documents by hash', () => {
    const c = CertificateInputSchema.parse(base);
    const text = renderCertificate({ ...c, dated: '2026-12-07' }, [
      { title: 'Email of 3 March 2026', fileName: 'email.pdf', sha256: 'a'.repeat(64), preservedOn: '2026-03-04' },
    ]);
    assert.match(text, /Section 84\(4\) of the Evidence Act 2011/);
    assert.match(text, /used regularly to store or process information/); // (a)
    assert.match(text, /regularly supplied to the computer in the ordinary course/); // (b)
    assert.match(text, /operating properly/); // (c)
    assert.match(text, /reproduces, or is derived from, information supplied/); // (d)
    assert.match(text, /responsible position/); // s.84(4)
    assert.match(text, /SHA-256: a{64}/);
    assert.match(text, /best of my knowledge and belief/);
    assert.match(text, /Dated at Lagos this 7 December 2026/);
  });

  it('needs an explanation when the computer was not working properly', () => {
    assert.equal(CertificateInputSchema.safeParse({ ...base, operatedProperly: false }).success, false);
    const c = CertificateInputSchema.parse({
      ...base,
      operatedProperly: false,
      malfunctionExplanation: 'the laptop restarted once on 2 May 2026 for a system update',
    });
    assert.match(renderCertificate({ ...c, dated: '2026-12-07' }, []), /save that: the laptop restarted/);
    assert.equal(CertificateInputSchema.safeParse({ ...base, periodTo: '2025-01-01' }).success, false);
  });
});
