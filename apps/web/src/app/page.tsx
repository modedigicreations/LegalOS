import type { Metadata } from 'next';
import Link from 'next/link';
import { LandingNav } from '@/components/landing/LandingNav';

export const metadata: Metadata = {
  title: 'LegalOS — matters, deadlines and documents for Nigerian legal teams',
  description:
    'One secure workspace for property transactions, contracts and corporate compliance: deadlines with reminders, a write-once document vault, AI summaries a lawyer verifies, and a client portal.',
  alternates: { canonical: '/' },
};

const PRACTICE = [
  {
    tag: 'Property',
    title: 'Conveyancing without the loose ends',
    points: [
      'A due-diligence checklist on every purchase',
      'Milestones signed off only with evidence attached',
      'Payment stages matched to receipts',
      'Hand a completed purchase straight to a contracts matter',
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
    tag: 'Compliance',
    title: 'Filings and obligations on a schedule',
    points: [
      'An obligations register per client or company',
      'Each deadline owned by a named person',
      'Proof of filing kept with the obligation',
      'Overdue items surface on the dashboard first',
    ],
  },
];

const FEATURES = [
  {
    title: 'Deadlines that chase themselves',
    body: 'Reminders go out 30, 7 and 1 day before anything is due — by email, SMS or WhatsApp — to the person responsible.',
  },
  {
    title: 'A client portal that shows only what you share',
    body: 'Clients follow their matter and send documents from their phone. Uploads wait in quarantine until someone in your team accepts them.',
  },
  {
    title: 'AI that drafts, lawyers that decide',
    body: 'LegalOS proposes a summary, parties and dates from a document. Nothing becomes a record until a lawyer verifies it.',
  },
  {
    title: 'Time and fees on the matter',
    body: 'Record hours and fixed fees as you work and see what is unbilled on each matter.',
  },
  {
    title: 'Ethical walls',
    body: 'Wall a colleague off a matter in one step. They stop seeing it everywhere, immediately.',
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
];

export default function LandingPage() {
  return (
    <>
      <header className="lp-header">
        <div className="lp-inner lp-header-row">
          <Link href="/" className="lp-brand" aria-label="LegalOS home">
            <span className="lp-mark" aria-hidden="true">
              L
            </span>
            LegalOS
          </Link>
          <nav aria-label="Account" className="lp-actions">
            <LandingNav />
          </nav>
        </div>
      </header>

      <main id="main">
        <section className="lp-hero" aria-labelledby="hero-title">
          <div className="lp-inner lp-hero-grid">
            <div>
              <p className="lp-eyebrow">For law firms, company secretaries and in-house teams in Nigeria</p>
              <h1 id="hero-title">Every matter, deadline and document in one secure workspace.</h1>
              <p className="lp-lede">
                LegalOS keeps property transactions, contracts and compliance work moving — with reminders that go out on
                time, a vault that can&apos;t be quietly changed, and a portal your clients can actually use.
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
                <span>Next deadlines</span>
                <span className="badge badge-danger">1 overdue</span>
              </div>
              <ul>
                <li>
                  <div>
                    <strong>CAC annual return</strong>
                    <small>Adebayo Holdings Ltd · Compliance</small>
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
                <li>
                  <div>
                    <strong>Notice period opens</strong>
                    <small>Facility management agreement · Contracts</small>
                  </div>
                  <span className="badge badge-info">in 24d</span>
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
            <div className="lp-grid-3">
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

        <section className="lp-section lp-alt" aria-labelledby="features-title">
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

      <footer className="lp-footer">
        <div className="lp-inner lp-footer-row">
          <span>© {new Date().getFullYear()} LegalOS</span>
          <nav aria-label="Footer">
            <Link href="/login">Sign in</Link>
            <Link href="/login?mode=portal">Client portal</Link>
            <Link href="/register">Create workspace</Link>
          </nav>
        </div>
      </footer>
    </>
  );
}
