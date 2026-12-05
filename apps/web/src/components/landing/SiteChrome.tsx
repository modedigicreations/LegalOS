import Link from 'next/link';
import type { ReactNode } from 'react';
import { LandingNav } from './LandingNav';

export const COMPANY = 'MODE Digital Creations Limited';
export const COMPANY_RC = 'RC 1694456';
export const COMPANY_ADDRESS =
  'No 5 Ordu Street, Rumuola/Stadium Link Road, Rumuola, Port Harcourt, Rivers State, Nigeria';
/** Mailbox for privacy requests and legal notices. */
export const LEGAL_EMAIL = 'legal@modedigitalcreations.ng';

/** "← LegalOS home" link for the stand-alone sign-in and sign-up pages. */
export function BackHome() {
  return (
    <Link href="/" className="auth-home">
      <span aria-hidden="true">←</span> Back to LegalOS home
    </Link>
  );
}

export function SiteHeader() {
  return (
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
  );
}

export function SiteFooter() {
  return (
    <footer className="lp-footer">
      <div className="lp-inner lp-footer-row">
        <span>LegalOS: A product of {COMPANY}</span>
        <nav aria-label="Footer">
          <Link href="/privacy">Privacy policy</Link>
          <Link href="/terms">Terms of use</Link>
          <Link href="/login">Sign in</Link>
          <Link href="/login?mode=portal">Client portal</Link>
        </nav>
      </div>
    </footer>
  );
}

/** Long-form page (policies) inside the public site's header and footer. */
export function DocumentPage({
  title,
  updated,
  intro,
  toc,
  children,
}: {
  title: string;
  updated: string;
  intro: ReactNode;
  toc: Array<[string, string]>;
  children: ReactNode;
}) {
  return (
    <>
      <SiteHeader />
      <main id="main" className="lp-doc">
        <div className="lp-inner lp-doc-inner">
          <h1>{title}</h1>
          <p className="lp-small">Last updated {updated}</p>
          <div className="lp-doc-intro">{intro}</div>
          <nav aria-label="On this page" className="lp-toc">
            <h2>On this page</h2>
            <ol>
              {toc.map(([id, label]) => (
                <li key={id}>
                  <a href={`#${id}`}>{label}</a>
                </li>
              ))}
            </ol>
          </nav>
          {children}
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
