import type { Metadata } from 'next';
import Link from 'next/link';
import { COMPANY, COMPANY_ADDRESS, COMPANY_RC, DocumentPage, LEGAL_EMAIL } from '@/components/landing/SiteChrome';

export const metadata: Metadata = {
  title: 'Privacy policy — LegalOS',
  description: `How ${COMPANY} collects, uses and protects personal data in LegalOS.`,
  alternates: { canonical: '/privacy' },
};

const TOC: Array<[string, string]> = [
  ['who', 'Who we are'],
  ['roles', 'Our role and your firm’s role'],
  ['collect', 'What we collect'],
  ['use', 'How we use it and why'],
  ['ai', 'AI-assisted features'],
  ['share', 'Who we share it with'],
  ['transfers', 'Where data is stored'],
  ['security', 'How we protect it'],
  ['retention', 'How long we keep it'],
  ['rights', 'Your rights'],
  ['cookies', 'Cookies'],
  ['children', 'Children'],
  ['changes', 'Changes to this policy'],
  ['contact', 'Contact and complaints'],
];

export default function PrivacyPage() {
  return (
    <DocumentPage
      title="Privacy policy"
      updated="5 December 2026"
      toc={TOC}
      intro={
        <p>
          This policy explains how {COMPANY} handles personal data when you use LegalOS — the website at
          legabriefcase.org, the firm workspace and the client portal. We process personal data in line with the
          Nigeria Data Protection Act 2023 (NDPA) and the regulations and guidance of the Nigeria Data Protection
          Commission (NDPC).
        </p>
      }
    >
      <section id="who" aria-labelledby="who-h">
        <h2 id="who-h">1. Who we are</h2>
        <p>
          LegalOS is a product of {COMPANY} (“MODE”, “we”, “us”), a company incorporated in Nigeria ({COMPANY_RC}),
          of {COMPANY_ADDRESS}. You can reach us about anything in this policy at{' '}
          <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>.
        </p>
      </section>

      <section id="roles" aria-labelledby="roles-h">
        <h2 id="roles-h">2. Our role and your firm’s role</h2>
        <p>LegalOS is used by law firms, businesses and their clients. Who decides what happens to data depends on the data:</p>
        <ul>
          <li>
            <strong>Matter data</strong> — matters, documents, deadlines, fees, notes, and the details of clients and other
            parties that a firm or business (a “workspace”) puts into LegalOS. The workspace decides why and how this data
            is processed and is the <strong>data controller</strong>. We process it only on the workspace’s instructions,
            as its <strong>data processor</strong>. If you are a client or other party to a matter, please contact the firm
            handling your matter about your data; we will help them respond.
          </li>
          <li>
            <strong>Account and service data</strong> — sign-in details, security logs and how the service is used. We are
            the <strong>data controller</strong> for this data.
          </li>
        </ul>
      </section>

      <section id="collect" aria-labelledby="collect-h">
        <h2 id="collect-h">3. What we collect</h2>
        <ul>
          <li>
            <strong>Account details:</strong> name, email address, optional mobile number, workspace name and type, your
            role, and the practice areas the workspace uses.
          </li>
          <li>
            <strong>Sign-in and security data:</strong> a one-way hash of your password (we never store the password
            itself), an encrypted authenticator (two-step sign-in) secret, session records, IP addresses used for rate
            limiting, and an audit trail of sensitive actions.
          </li>
          <li>
            <strong>Matter data a workspace adds:</strong> documents and their text, names and contact details of clients
            and other parties, property, contract and company details, deadlines, payments and fee records. This can
            include identity documents and other sensitive information where a matter needs it.
          </li>
          <li>
            <strong>Portal uploads:</strong> files a client sends to their lawyer through the portal. These are held in
            quarantine until the firm accepts or rejects them.
          </li>
          <li>
            <strong>Messages we send:</strong> records of deadline reminders (to whom, by which channel, when, and whether
            delivery succeeded).
          </li>
        </ul>
        <p>We do not buy personal data, and we do not use advertising or third-party tracking on LegalOS.</p>
      </section>

      <section id="use" aria-labelledby="use-h">
        <h2 id="use-h">4. How we use it and why</h2>
        <table className="lp-table">
          <thead>
            <tr>
              <th scope="col">Purpose</th>
              <th scope="col">Lawful basis (NDPA s.25)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Providing LegalOS to a workspace and its clients: storing matters and documents, running deadlines and the portal</td>
              <td>Performance of a contract; for matter data, the workspace’s instructions</td>
            </tr>
            <tr>
              <td>Sending deadline reminders by email, SMS or WhatsApp to the people a workspace names</td>
              <td>Performance of a contract; the workspace’s instructions</td>
            </tr>
            <tr>
              <td>Keeping accounts secure: two-step sign-in, rate limiting, detecting misuse, the audit ledger</td>
              <td>Legitimate interests in a secure service; legal obligation to secure personal data</td>
            </tr>
            <tr>
              <td>Service messages about your account, security or changes to these terms</td>
              <td>Performance of a contract; legitimate interests</td>
            </tr>
            <tr>
              <td>Complying with law, court orders and lawful requests from regulators</td>
              <td>Legal obligation</td>
            </tr>
          </tbody>
        </table>
        <p>We do not use matter data to market to anyone, and we do not sell personal data.</p>
      </section>

      <section id="ai" aria-labelledby="ai-h">
        <h2 id="ai-h">5. AI-assisted features</h2>
        <p>
          LegalOS can propose a summary, parties, reference numbers, key contract terms and dates from a document. This
          analysis runs inside LegalOS: document content is <strong>not</strong> sent to third-party AI providers and is
          not used to train any model. Every proposal is marked as unverified until a lawyer in the workspace reviews it,
          and nothing becomes part of the record — or creates a deadline — until they do.
        </p>
      </section>

      <section id="share" aria-labelledby="share-h">
        <h2 id="share-h">6. Who we share it with</h2>
        <p>We share personal data only as needed to run LegalOS:</p>
        <ul>
          <li>
            <strong>Within a workspace:</strong> staff of a workspace see its data according to their role and any ethical
            walls. Clients and other parties see only what the workspace chooses to share with them in the portal.
          </li>
          <li>
            <strong>Service providers (sub-processors):</strong> cloud hosting and database infrastructure; Termii, a
            Nigerian messaging provider, for SMS and WhatsApp reminders where a workspace turns them on; and our email
            delivery provider for email reminders. They act on our instructions under written terms that require them to
            protect the data.
          </li>
          <li>
            <strong>Authorities:</strong> where the law requires it, for example a court order. Where allowed, we will tell
            the affected workspace first.
          </li>
          <li>
            <strong>A buyer of our business:</strong> if MODE is reorganised or sold, under the same protections as this
            policy.
          </li>
        </ul>
        <p>
          LegalOS platform administrators at MODE can see each workspace’s name and counts (staff, matters, open
          deadlines) to operate the service. They cannot open matters or documents through the platform tools.
        </p>
      </section>

      <section id="transfers" aria-labelledby="transfers-h">
        <h2 id="transfers-h">7. Where data is stored</h2>
        <p>
          LegalOS runs on cloud infrastructure that may be located outside Nigeria. Where personal data leaves Nigeria we
          rely on the transfer grounds in Part VIII of the NDPA — including appropriate contractual safeguards with our
          providers — and we keep the protections in this policy in place wherever the data is held.
        </p>
      </section>

      <section id="security" aria-labelledby="security-h">
        <h2 id="security-h">8. How we protect it</h2>
        <ul>
          <li>All traffic is encrypted in transit (HTTPS).</li>
          <li>Two-step sign-in is required for every staff account, with a fresh code before sensitive actions.</li>
          <li>Each workspace’s data is isolated inside the database itself, not only by the application.</li>
          <li>Documents are stored write-once and encrypted with a key unique to the workspace.</li>
          <li>Sensitive actions are written to a hash-chained audit ledger that can be independently re-checked.</li>
          <li>Session tokens are kept in secure, http-only cookies and short-lived memory, never in browser storage.</li>
        </ul>
        <p>
          No system is perfectly secure. If a breach affects personal data we will act promptly, notify the NDPC within 72
          hours where the NDPA requires it, and tell affected workspaces and individuals without undue delay.
        </p>
      </section>

      <section id="retention" aria-labelledby="retention-h">
        <h2 id="retention-h">9. How long we keep it</h2>
        <ul>
          <li>
            <strong>Matter data</strong> is kept for as long as the workspace keeps its account, or as the workspace
            instructs. Legal and professional rules often require firms to keep client files for years; the workspace
            decides this.
          </li>
          <li>
            <strong>Documents and the audit ledger</strong> are append-only by design so the record can be trusted: new
            versions are added rather than old ones overwritten.
          </li>
          <li>
            <strong>When a workspace closes</strong>, we will make its data available for export on request and then delete
            or anonymise it within a reasonable period, except where we must keep something by law or to establish,
            exercise or defend legal claims.
          </li>
          <li>
            <strong>Sign-in sessions</strong> expire after 7 days of inactivity; security logs are kept only as long as
            needed for security and legal purposes.
          </li>
        </ul>
      </section>

      <section id="rights" aria-labelledby="rights-h">
        <h2 id="rights-h">10. Your rights</h2>
        <p>Under the NDPA you have the right to:</p>
        <ul>
          <li>be informed about how your data is used (this policy);</li>
          <li>access a copy of your personal data;</li>
          <li>have inaccurate data corrected;</li>
          <li>have data erased where there is no longer a lawful reason to keep it;</li>
          <li>restrict or object to some processing;</li>
          <li>receive your data in a portable format;</li>
          <li>withdraw consent where processing relies on consent; and</li>
          <li>not be subject to a decision based solely on automated processing that significantly affects you.</li>
        </ul>
        <p>
          For account data, email <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>. For data in a matter, contact the
          firm or business handling it; we will support them. We respond within the time the NDPA allows and may need to
          confirm your identity first. Some rights are limited where, for example, a firm must keep records by law or
          legal professional privilege applies.
        </p>
      </section>

      <section id="cookies" aria-labelledby="cookies-h">
        <h2 id="cookies-h">11. Cookies</h2>
        <p>
          LegalOS uses only cookies that are strictly necessary to keep you signed in securely: an http-only session
          cookie and a small cookie that remembers which workspace you are in. We do not use analytics, advertising or
          social-media cookies, so there is nothing to opt out of.
        </p>
      </section>

      <section id="children" aria-labelledby="children-h">
        <h2 id="children-h">12. Children</h2>
        <p>
          LegalOS is for professional use and is not directed at children. A matter may include information about a
          child (for example, in an estate or property matter); the workspace is responsible for having a lawful basis
          for it.
        </p>
      </section>

      <section id="changes" aria-labelledby="changes-h">
        <h2 id="changes-h">13. Changes to this policy</h2>
        <p>
          We will post any change here and update the date at the top. If a change materially affects how we use personal
          data, we will tell workspace administrators before it takes effect.
        </p>
      </section>

      <section id="contact" aria-labelledby="contact-h">
        <h2 id="contact-h">14. Contact and complaints</h2>
        <p>
          {COMPANY} ({COMPANY_RC}), {COMPANY_ADDRESS}. Email{' '}
          <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>. If you are not satisfied with our
          response, you may complain to the Nigeria Data Protection Commission (ndpc.gov.ng).
        </p>
        <p>
          See also our <Link href="/terms">Terms of use</Link>.
        </p>
      </section>
    </DocumentPage>
  );
}
