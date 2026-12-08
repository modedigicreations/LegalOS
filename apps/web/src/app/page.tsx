import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteFooter, SiteHeader } from '@/components/landing/SiteChrome';

export const metadata: Metadata = {
  title: 'LegalOS — practice management for Nigerian law firms',
  description:
    'Court diary, client account, fee notes, s.84 certificates and court bundles, electronic signatures, property completions, CAC secretarial, WhatsApp client updates, and conflict checks with client due diligence, in one secure workspace with a client portal.',
  alternates: { canonical: '/' },
};

const PRACTICE = [
  {
    tag: 'Litigation',
    title: 'Every court date and the deadlines that follow',
    points: [
      'A firm-wide court diary across all courts',
      'Filing deadlines worked out from the court rules',
      'Adjournments and outcomes kept with the case',
      'Exhibits, s.84 certificates and bundles in one place',
    ],
  },
  {
    tag: 'Property',
    title: 'Conveyancing without the loose ends',
    points: [
      'A due-diligence checklist on every purchase',
      "Completion steps from offer to Governor's consent and registration",
      'Milestones signed off only with evidence attached',
      'The buyer sees progress in their portal',
    ],
  },
  {
    tag: 'Contracts',
    title: 'Know what you signed and when it ends',
    points: [
      'Draft from your own templates',
      'Key terms read out for a lawyer to confirm',
      'Expiry and notice dates become deadlines automatically',
      'One register of every active agreement',
    ],
  },
  {
    tag: 'Corporate',
    title: 'Company secretarial on a schedule',
    points: [
      'Companies and business names with their CAC numbers',
      'Registers of directors and shareholders that keep their history',
      'Annual returns and AGMs scheduled, with reminders',
      'An obligations register for each client',
    ],
  },
];

const MODULES = [
  {
    tag: 'Court diary',
    title: 'Never miss a hearing or a filing date',
    points: [
      'Every hearing across the firm, by day and by lawyer',
      'Deadlines worked out from the rules, with a warning when one lands in the court vacation',
      'Each adjournment and outcome recorded against the case',
    ],
  },
  {
    tag: 'Client account',
    title: "Clients' money, kept apart and accounted for",
    points: [
      'A ledger for each client in each client bank account',
      'A second person approves every payout, and no client can be overdrawn',
      'Reconcile against the bank statement; clients see their own statement',
    ],
  },
  {
    tag: 'Fee notes',
    title: 'Bill, get paid, and know what is outstanding',
    points: [
      'Fee notes from recorded time and fees, with VAT where you are registered',
      'Withholding tax deducted by companies and government tracked until the credit note arrives',
      'Clients pay by bank transfer and tell you in the portal; card payments through your own Paystack account',
    ],
  },
  {
    tag: 'Evidence',
    title: 's.84 certificates and court bundles',
    points: [
      'A draft certificate under s.84 of the Evidence Act 2011 from your answers, locked once final',
      'Bundles with a cover, an index with page ranges, and every exhibit stamped and numbered',
      'A schedule of document fingerprints at the end, so anyone can check nothing changed',
      'Send a final certificate for electronic signature; the signed copy files itself',
    ],
  },
  {
    tag: 'Completions',
    title: 'Property completions you can see at a glance',
    points: [
      'Each purchase tracked step by step, with dates and proof',
      'A firm board showing which completions have stalled and for how long',
      'Clients see plain-English progress in their portal',
    ],
  },
  {
    tag: 'CAC',
    title: 'Company secretarial without the spreadsheet',
    points: [
      'Directors, shareholders and secretaries, with every change kept',
      'Annual returns, AGMs and change filings due, by company and across the firm',
      'Filing evidence stored with each filing',
    ],
  },
  {
    tag: 'Client updates',
    title: 'Keep clients informed on WhatsApp',
    points: [
      'Post an update once: it appears in the portal and goes by WhatsApp to people who agreed',
      'Optional automatic updates for court dates, fee notes, payments, property steps and CAC filings',
      'Consent recorded; clients can switch WhatsApp off themselves',
    ],
  },
  {
    tag: 'Compliance',
    title: 'Conflict checks and client due diligence',
    points: [
      'Search every name the firm holds before you take on work, allowing for spelling slips and titles',
      'Client due diligence with a second approval for high-risk clients and politically exposed persons',
      'Cash over the legal limit flagged for review',
    ],
  },
];

const FEATURES = [
  {
    title: 'Deadlines that chase themselves',
    body: 'Reminders go out 30, 7 and 1 day before anything is due, by email, SMS or WhatsApp, to the person responsible.',
  },
  {
    title: 'A client portal that shows only what you share',
    body: 'Clients follow their matter, see court dates, fee notes and their money statement, and send documents from their phone. Uploads wait in quarantine until your team accepts them.',
  },
  {
    title: 'Electronic signatures built in',
    body: 'Send a PDF to clients and colleagues to sign from their phone. The signed copy, with a signing certificate, goes straight back into the Matter Vault.',
  },
  {
    title: 'Authenticator set-up by QR code',
    body: 'Scan once with Google Authenticator, Microsoft Authenticator or 1Password. No typing long keys.',
  },
  {
    title: 'AI that drafts, lawyers that decide',
    body: 'LegalOS proposes a summary, parties and dates from a document. Nothing becomes a record until a lawyer verifies it.',
  },
  {
    title: 'Ethical walls and restricted matters',
    body: 'Wall a colleague off a matter, or restrict it to a named team. Conflict searches still find names there without showing who or what.',
  },
  {
    title: 'Roles that fit a law firm',
    body: 'Managing partner, partners, lawyers, paralegals, finance and compliance officers each get the access their work needs.',
  },
  {
    title: 'More than one firm? One login.',
    body: 'Staff who work across workspaces switch between them from the top bar, with each kept fully separate.',
  },
];

const SECURITY = [
  ['Two-step sign-in for every staff account', 'An authenticator code at sign-in, and again before sensitive actions such as verifying a payment or sharing with a client.'],
  ['Workspaces sealed from each other', 'Isolation is enforced inside the database itself, not just in the app.'],
  ['A vault that cannot be rewritten', 'Documents are stored write-once and encrypted with a key unique to your workspace. New versions are added; old ones stay.'],
  ['An audit trail you can check', 'Every sensitive action is written to a hash-chained ledger. Anyone with access can re-verify it from the Security page.'],
  ['Records the database itself protects', 'Payouts need a second approver, client balances cannot go below zero, and final certificates, fee notes and conflict decisions cannot be quietly edited.'],
  ['Restricted matters stay restricted', 'Only the named team can open them. Conflict searches report a match there without revealing the matter or the name.'],
];

export default function LandingPage() {
  return (
    <>
      <SiteHeader />

      <main id="main">
        <section className="lp-hero" aria-labelledby="hero-title">
          <div className="lp-inner lp-hero-grid">
            <div>
              <p className="lp-eyebrow">For law firms, company secretaries and in-house teams in Nigeria</p>
              <h1 id="hero-title">Run your whole practice, from the court diary to the client account, in one secure workspace.</h1>
              <p className="lp-lede">
                Hearings and filing deadlines, clients&apos; money, fee notes, evidence bundles, property completions and
                company secretarial work, with conflict checks before you start and WhatsApp updates your clients will
                actually read.
              </p>
              <div className="lp-cta">
                <Link className="btn lp-btn-lg" href="/register">
                  Create your workspace
                </Link>
                <Link className="btn btn-secondary lp-btn-lg" href="/login">
                  Sign in
                </Link>
              </div>
              <p className="lp-small">Clients: your lawyer sends your portal sign-in. Use “Client portal” on the sign-in page.</p>
            </div>
            <div className="lp-preview" aria-hidden="true">
              <div className="lp-preview-head">
                <span>This week</span>
                <span className="badge badge-danger">1 overdue</span>
              </div>
              <ul>
                <li>
                  <div>
                    <strong>Hearing: FHC/L/CS/1182/2026</strong>
                    <small>Federal High Court, Lagos · Litigation</small>
                  </div>
                  <span className="badge badge-info">tomorrow</span>
                </li>
                <li>
                  <div>
                    <strong>CAC annual return</strong>
                    <small>Adebayo Holdings Ltd · Company secretarial</small>
                  </div>
                  <span className="badge badge-danger">2d overdue</span>
                </li>
                <li>
                  <div>
                    <strong>Governor&apos;s consent filing</strong>
                    <small>14 Bourdillon Road · Property</small>
                  </div>
                  <span className="badge badge-warn">in 6d</span>
                </li>
              </ul>
              <div className="lp-preview-foot">Reminders: 30 · 7 · 1 days before · Email, SMS, WhatsApp</div>
            </div>
          </div>
        </section>

        <section className="lp-section" aria-labelledby="practice-title">
          <div className="lp-inner">
            <h2 id="practice-title" className="lp-h2">
              Built around the work you already do
            </h2>
            <p className="lp-sub">Turn on the practice areas you need. Each gets its own checklists, documents and deadlines.</p>
            <div className="lp-grid-4">
              {PRACTICE.map((p) => (
                <article key={p.tag} className="lp-card">
                  <span className="lp-tag">{p.tag}</span>
                  <h3>{p.title}</h3>
                  <ul className="lp-ticks">
                    {p.points.map((pt) => (
                      <li key={pt}>{pt}</li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-section lp-alt" aria-labelledby="modules-title" id="features">
          <div className="lp-inner">
            <h2 id="modules-title" className="lp-h2">
              Everything a Nigerian practice runs on
            </h2>
            <p className="lp-sub">Eight tools that work together on the same matters, the same deadlines and the same client portal.</p>
            <div className="lp-grid-2">
              {MODULES.map((m) => (
                <article key={m.tag} className="lp-card">
                  <span className="lp-tag">{m.tag}</span>
                  <h3>{m.title}</h3>
                  <ul className="lp-ticks">
                    {m.points.map((pt) => (
                      <li key={pt}>{pt}</li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
            <p className="lp-small">
              LegalOS organises your work; it does not file with courts or the CAC, hold client money, or give legal advice.
            </p>
          </div>
        </section>

        <section className="lp-section" aria-labelledby="features-title">
          <div className="lp-inner">
            <h2 id="features-title" className="lp-h2">
              Less chasing, fewer surprises
            </h2>
            <div className="lp-grid-3">
              {FEATURES.map((f) => (
                <div key={f.title} className="lp-feature">
                  <h3>{f.title}</h3>
                  <p>{f.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-section lp-dark" aria-labelledby="security-title">
          <div className="lp-inner">
            <h2 id="security-title" className="lp-h2">
              Security that holds up to scrutiny
            </h2>
            <p className="lp-sub">Client files deserve more than a shared drive. LegalOS was designed for it from the first line.</p>
            <dl className="lp-security">
              {SECURITY.map(([t, b]) => (
                <div key={t}>
                  <dt>{t}</dt>
                  <dd>{b}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="lp-section" aria-labelledby="steps-title">
          <div className="lp-inner">
            <h2 id="steps-title" className="lp-h2">
              Up and running in an afternoon
            </h2>
            <ol className="lp-steps">
              <li>
                <h3>Create your workspace</h3>
                <p>Name your firm, pick your practice areas and set up your authenticator app.</p>
              </li>
              <li>
                <h3>Invite your team</h3>
                <p>Partners, lawyers, paralegals and finance each get the access their role needs.</p>
              </li>
              <li>
                <h3>Open your first matter</h3>
                <p>Upload documents, set deadlines and invite the client to their portal when you&apos;re ready.</p>
              </li>
            </ol>
            <div className="lp-final">
              <h2 className="lp-h2">Bring your next matter into LegalOS.</h2>
              <div className="lp-cta">
                <Link className="btn lp-btn-lg" href="/register">
                  Create your workspace
                </Link>
                <Link className="btn btn-secondary lp-btn-lg" href="/login">
                  Sign in
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </>
  );
}
