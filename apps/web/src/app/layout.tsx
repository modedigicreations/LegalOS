import type { Metadata, Viewport } from 'next';
import { LEGALOS_NON_RELIANCE_DISCLAIMER } from '@legalos/contracts';
import { SessionProvider } from '@/lib/client/session';
import './globals.css';

export const metadata: Metadata = {
  title: 'LegalOS',
  description:
    'Security-first legal matter management, conveyancing due diligence, deadlines, contracts and a unified client portal.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0f1f38',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a href="#main" className="skip-link visually-hidden">
          Skip to main content
        </a>
        <aside aria-label="Legal guardrail notice" className="guardrail-banner">
          <div className="guardrail-inner">
            <strong>Professional guardrail:</strong> {LEGALOS_NON_RELIANCE_DISCLAIMER}
          </div>
        </aside>
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
