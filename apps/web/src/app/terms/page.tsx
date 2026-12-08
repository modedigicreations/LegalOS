import type { Metadata } from 'next';
import Link from 'next/link';
import { LEGALOS_NON_RELIANCE_DISCLAIMER } from '@legalos/contracts';
import { COMPANY, COMPANY_ADDRESS, COMPANY_RC, DocumentPage, LEGAL_EMAIL } from '@/components/landing/SiteChrome';

export const metadata: Metadata = {
  title: 'Terms of use — LegalOS',
  description: `The terms on which ${COMPANY} provides LegalOS.`,
  alternates: { canonical: '/terms' },
};

const TOC: Array<[string, string]> = [
  ['agreement', 'These terms'],
  ['service', 'The service'],
  ['not-advice', 'LegalOS is not legal advice'],
  ['accounts', 'Accounts and security'],
  ['workspace', 'Workspaces and your content'],
  ['portal', 'Client portal users'],
  ['use', 'Acceptable use'],
  ['ai', 'AI-assisted features'],
  ['reminders', 'Reminders and deadlines'],
  ['filings', 'Courts, CAC and evidence'],
  ['money', 'Client money and payments'],
  ['messages', 'WhatsApp and client updates'],
  ['compliance', 'Conflict checks and due diligence'],
  ['fees', 'Fees'],
  ['data', 'Data protection'],
  ['ip', 'Our intellectual property'],
  ['availability', 'Availability and changes'],
  ['suspension', 'Suspension and termination'],
  ['liability', 'Warranties and liability'],
  ['indemnity', 'Indemnity'],
  ['law', 'Governing law and disputes'],
  ['general', 'General'],
  ['contact', 'Contact'],
];

export default function TermsPage() {
  return (
    <DocumentPage
      title="Terms of use"
      updated="8 December 2026"
      toc={TOC}
      intro={
        <p>
          These terms govern your use of LegalOS, provided by {COMPANY}. Please read them carefully — by creating a
          workspace, accepting an invitation or signing in to the client portal, you agree to them.
        </p>
      }
    >
      <section id="agreement" aria-labelledby="agreement-h">
        <h2 id="agreement-h">1. These terms</h2>
        <p>
          “MODE”, “we” and “us” mean {COMPANY}, a company incorporated in Nigeria ({COMPANY_RC}) whose address is{' '}
          {COMPANY_ADDRESS}. A “workspace” is the firm or business account that subscribes to
          LegalOS; the person who creates it confirms they are authorised to accept these terms on the workspace’s behalf.
          “You” means the workspace and each person who uses LegalOS, including staff and portal users. If a workspace has
          signed a separate written agreement with MODE, that agreement takes priority where it conflicts with these terms.
        </p>
      </section>

      <section id="service" aria-labelledby="service-h">
        <h2 id="service-h">2. The service</h2>
        <p>
          LegalOS is software for organising legal work: matters, documents, due-diligence checklists, milestones and
          payment stages, contracts, compliance obligations, deadlines and reminders; a court diary; client account
          ledgers; time, fee records and fee notes; s.84 certificates and court bundles; property completion tracking;
          company secretarial registers and filings; client updates by portal and WhatsApp; conflict checks and client
          due diligence; and a portal for clients and other parties. Features available to a workspace depend on the practice areas it enables and any
          plan it subscribes to.
        </p>
      </section>

      <section id="not-advice" aria-labelledby="not-advice-h">
        <h2 id="not-advice-h">3. LegalOS is not legal advice</h2>
        <p className="lp-callout">{LEGALOS_NON_RELIANCE_DISCLAIMER}</p>
        <p>
          MODE is not a law firm and does not provide legal services. Workspaces and their professionals remain fully
          responsible for their advice, judgement, filings, searches, deadlines and compliance with the rules of their
          profession, including the Rules of Professional Conduct for Legal Practitioners. Checklists, templates,
          extracted terms, computed dates, draft certificates, conflict-search results and compliance flags are aids, not
          guarantees.
        </p>
      </section>

      <section id="accounts" aria-labelledby="accounts-h">
        <h2 id="accounts-h">4. Accounts and security</h2>
        <ul>
          <li>Give accurate information and keep it up to date.</li>
          <li>
            Keep your password and authenticator app secure, and do not share your account. Every staff account must use
            two-step sign-in.
          </li>
          <li>Tell us promptly at {LEGAL_EMAIL} if you suspect your account has been misused.</li>
          <li>
            Workspace administrators are responsible for who they invite, the roles they give, ethical walls, and removing
            access when someone leaves.
          </li>
        </ul>
      </section>

      <section id="workspace" aria-labelledby="workspace-h">
        <h2 id="workspace-h">5. Workspaces and your content</h2>
        <p>
          Everything a workspace or its users put into LegalOS — documents, matter details, notes and records (“your
          content”) — belongs to the workspace or its clients. You give MODE a limited licence to host, store, copy,
          process and display your content only to provide, secure and support LegalOS for you.
        </p>
        <p>
          You are responsible for your content: that you are entitled to upload it, that you have a lawful basis to
          process any personal data in it, that you meet your duties of confidentiality, and that what you choose to share
          with portal users is appropriate. Documents are stored write-once: new versions are added rather than existing
          ones changed, so think before uploading.
        </p>
      </section>

      <section id="portal" aria-labelledby="portal-h">
        <h2 id="portal-h">6. Client portal users</h2>
        <p>
          If a firm or business invited you to the portal, your access is provided at their request and they control what
          you can see. Questions about your matter should go to them. Files you send through the portal are held for the
          firm to review; sending a file does not mean it has been accepted or acted on. The firm can end your access at
          any time.
        </p>
      </section>

      <section id="use" aria-labelledby="use-h">
        <h2 id="use-h">7. Acceptable use</h2>
        <p>You must not:</p>
        <ul>
          <li>break the law, or use LegalOS to facilitate fraud, money laundering or any other offence;</li>
          <li>upload malware, or content you have no right to hold or share;</li>
          <li>try to access another workspace’s data, bypass security controls, or probe, scan or test LegalOS’s security without our written permission;</li>
          <li>overload, disrupt or reverse-engineer the service, except as the law allows;</li>
          <li>scrape LegalOS or use it to build a competing product; or</li>
          <li>resell or provide access to LegalOS to others except as these terms allow.</li>
        </ul>
        <p>
          If you find a security weakness, please report it to {LEGAL_EMAIL}. We welcome good-faith reports and will not
          pursue researchers who act responsibly and do not access or keep other people’s data.
        </p>
      </section>

      <section id="ai" aria-labelledby="ai-h">
        <h2 id="ai-h">8. AI-assisted features</h2>
        <p>
          Summaries, parties, references, key terms and dates proposed by LegalOS may be incomplete or wrong. They stay
          unverified until a lawyer in the workspace reviews them, and you must check them against the source document
          before relying on them. Document content is not sent to third-party AI providers or used to train models.
        </p>
      </section>

      <section id="reminders" aria-labelledby="reminders-h">
        <h2 id="reminders-h">9. Reminders and deadlines</h2>
        <p>
          LegalOS sends reminders by email, SMS or WhatsApp where a workspace has enabled them. Delivery depends on
          networks and providers outside our control, so reminders can be delayed or fail. Reminders support — they do not
          replace — your own diary and supervision. Due dates are only as accurate as the dates and terms entered.
        </p>
      </section>

      <section id="filings" aria-labelledby="filings-h">
        <h2 id="filings-h">10. Courts, CAC and evidence</h2>
        <p>
          LegalOS does not file anything with a court, the Corporate Affairs Commission, a land registry or any other
          authority. Filing deadlines are worked out from the rules and dates you enter and the court calendars we hold,
          which may not reflect every rule change, practice direction or court closure; check them. A draft s.84
          certificate is wording for a lawyer to settle and a proper person to sign; whether it satisfies the Evidence Act
          and a particular court is for you. Court bundles are built from the documents you choose, in the order you set.
        </p>
        <p>
          Electronic signatures in LegalOS record who signed, when, how they were identified and exactly which document
          they signed. Whether a document may be signed electronically, and whether a signature is enough for a particular
          purpose or court, is for you. Some documents, such as wills, cannot be signed this way. LegalOS checks the identity
          of a signer only by their LegalOS sign-in (and, for staff, their authenticator code); it does not verify
          identity documents.
        </p>
      </section>

      <section id="money" aria-labelledby="money-h">
        <h2 id="money-h">11. Client money and payments</h2>
        <p>
          LegalOS does not hold, receive or move money. Client account ledgers, reconciliations and fee notes record what
          the workspace tells us happened in its own bank accounts. The workspace remains responsible for keeping client
          money separate, for its accounts, for tax, and for complying with the rules that govern client money.
        </p>
        <p>
          If a workspace connects its own Paystack account, card payments are made to that account under Paystack’s terms,
          and any refund, chargeback or dispute is between the workspace, its client and Paystack. The workspace keeps its
          Paystack secret key confidential and may remove it at any time.
        </p>
      </section>

      <section id="messages" aria-labelledby="messages-h">
        <h2 id="messages-h">12. WhatsApp and client updates</h2>
        <p>
          A workspace must send WhatsApp updates only to people who have agreed to receive them, record how they agreed,
          and respect a request to stop. It is responsible for what its updates say: keep them to plain facts, and do not
          send advice or privileged material by WhatsApp. WhatsApp messages travel through Termii and Meta’s WhatsApp
          service under their terms, and may be delayed, refused or not delivered. The portal copy of each update is the
          record.
        </p>
      </section>

      <section id="compliance" aria-labelledby="compliance-h">
        <h2 id="compliance-h">13. Conflict checks and due diligence</h2>
        <p>
          A conflict search finds only names that have been entered in LegalOS, and its name matching can miss a match or
          suggest a wrong one. Deciding whether there is a conflict, and whether it can be waived, is a professional
          judgement for the workspace. Client due diligence, risk ratings and cash-limit flags help a workspace keep its
          records; they do not satisfy its anti-money-laundering obligations on their own. LegalOS does not make reports
          to the Nigerian Financial Intelligence Unit or any other authority; that decision stays with the workspace.
        </p>
      </section>

      <section id="fees" aria-labelledby="fees-h">
        <h2 id="fees-h">14. Fees</h2>
        <p>
          Where a workspace subscribes to a paid plan, the price, billing period and payment terms shown when it subscribes
          (or in its order form) apply. Fees are exclusive of VAT and other taxes unless stated. If fees are unpaid after
          notice, we may suspend the workspace under section 18. We will give at least 30 days’ notice of any price change,
          and it takes effect from the next billing period.
        </p>
      </section>

      <section id="data" aria-labelledby="data-h">
        <h2 id="data-h">15. Data protection</h2>
        <p>
          For personal data in your content, the workspace is the data controller and MODE is its data processor. We will
          process that data only on the workspace’s documented instructions (these terms and its use of LegalOS), keep it
          confidential, protect it with appropriate security, use only sub-processors bound by equivalent obligations,
          help the workspace answer data-subject requests and meet its obligations under the Nigeria Data Protection Act
          2023, notify it without undue delay of a personal data breach, and delete or return the data when the service
          ends, subject to legal requirements. Our <Link href="/privacy">Privacy policy</Link> explains how we handle data
          for which we are the controller.
        </p>
      </section>

      <section id="ip" aria-labelledby="ip-h">
        <h2 id="ip-h">16. Our intellectual property</h2>
        <p>
          LegalOS, its software, design and documentation belong to MODE and its licensors. We give you a non-exclusive,
          non-transferable right to use LegalOS during your subscription for your internal business purposes. If you send
          us suggestions, we may use them without obligation to you.
        </p>
      </section>

      <section id="availability" aria-labelledby="availability-h">
        <h2 id="availability-h">17. Availability and changes</h2>
        <p>
          We work to keep LegalOS available and secure, but it may occasionally be unavailable for maintenance, upgrades or
          reasons beyond our control. We may improve or change features; if we remove something a workspace materially
          relies on, we will give reasonable notice. Keep your own copies of documents you must retain.
        </p>
      </section>

      <section id="suspension" aria-labelledby="suspension-h">
        <h2 id="suspension-h">18. Suspension and termination</h2>
        <p>
          A workspace may stop using LegalOS at any time. We may suspend or end access — for one user or a whole workspace —
          if fees remain unpaid after notice, if these terms are seriously breached, to protect the security of LegalOS or
          other users, or where the law requires. Where practical we will give notice first and a chance to put things
          right. A suspension stops sign-in but does not delete data. After a workspace’s account ends, we will make its
          content available for export on request for at least 30 days and then delete it, except what we must keep by law.
        </p>
      </section>

      <section id="liability" aria-labelledby="liability-h">
        <h2 id="liability-h">19. Warranties and liability</h2>
        <p>
          We will provide LegalOS with reasonable skill and care. Beyond that, and to the extent the law allows, LegalOS is
          provided “as is”, without other warranties, including that it will be error-free or suit a particular purpose.
        </p>
        <p>To the extent the law allows:</p>
        <ul>
          <li>
            neither party is liable for indirect or consequential loss, or loss of profit, revenue, goodwill or business
            opportunity;
          </li>
          <li>
            MODE is not liable for loss caused by a missed hearing, deadline, filing, reminder or message, by a conflict
            or compliance check that missed something, or by reliance on unverified AI-proposed information or draft
            documents, where the workspace’s own professional checks would have prevented it; and
          </li>
          <li>
            each party’s total liability arising from these terms in any 12-month period is limited to the fees the
            workspace paid MODE in that period (or ₦100,000 if no fees were paid).
          </li>
        </ul>
        <p>
          Nothing in these terms limits liability for fraud, for death or personal injury caused by negligence, or for
          anything else that cannot be limited by law.
        </p>
      </section>

      <section id="indemnity" aria-labelledby="indemnity-h">
        <h2 id="indemnity-h">20. Indemnity</h2>
        <p>
          A workspace will compensate MODE for reasonable losses and costs arising from third-party claims caused by its
          content or by its users’ breach of section 7 (Acceptable use) or of the law.
        </p>
      </section>

      <section id="law" aria-labelledby="law-h">
        <h2 id="law-h">21. Governing law and disputes</h2>
        <p>
          These terms are governed by the laws of the Federal Republic of Nigeria. If a dispute arises, the parties will
          first try in good faith to settle it within 30 days of written notice. If they cannot, it will be referred to
          arbitration in Lagos under the Arbitration and Mediation Act 2023, before a sole arbitrator, in English. Either
          party may still seek urgent interim relief from a court of competent jurisdiction.
        </p>
      </section>

      <section id="general" aria-labelledby="general-h">
        <h2 id="general-h">22. General</h2>
        <ul>
          <li>We may update these terms. We will post changes here and give workspace administrators at least 30 days’ notice of material changes; continuing to use LegalOS after that means you accept them.</li>
          <li>Neither party is responsible for delays caused by events beyond its reasonable control.</li>
          <li>You may not transfer these terms without our consent; we may transfer them to a successor of our business.</li>
          <li>If part of these terms is unenforceable, the rest continues to apply.</li>
          <li>Not enforcing a right straight away does not waive it.</li>
          <li>These terms, any order form and our Privacy policy are the whole agreement about LegalOS.</li>
        </ul>
      </section>

      <section id="contact" aria-labelledby="contact-h">
        <h2 id="contact-h">23. Contact</h2>
        <p>
          {COMPANY} ({COMPANY_RC}), {COMPANY_ADDRESS}. Email{' '}
          <a href={`mailto:${LEGAL_EMAIL}`}>{LEGAL_EMAIL}</a>. Legal notices may be sent to that address or email.
        </p>
      </section>
    </DocumentPage>
  );
}
