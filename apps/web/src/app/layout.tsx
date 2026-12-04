import type { Metadata } from 'next';
import { LEGALOS_NON_RELIANCE_DISCLAIMER } from '@legalos/contracts';
import './globals.css';

export const metadata: Metadata = {
  title: 'Matter & Conveyancing Command Center | LegalOS',
  description:
    'Security-first legal work, conveyancing due diligence, AI document quarantine, and unified client portal.',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <a href="#main-heading" className="skip-link visually-hidden">
          Skip to main content
        </a>
        <aside
          aria-label="Legal guardrail notice"
          className="guardrail-banner"
        >
          <div className="guardrail-inner">
            <strong>Professional Guardrail:</strong>{' '}
            {LEGALOS_NON_RELIANCE_DISCLAIMER}
          </div>
        </aside>
        {children}
      </body>
    </html>
  );
}
