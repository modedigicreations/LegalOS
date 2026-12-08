'use client';

import QRCode from 'qrcode';
import { useEffect, useState } from 'react';

/**
 * Scannable QR code for an authenticator app, with the key and a phone link
 * as fallbacks. The code is drawn in the browser; the key never leaves it.
 */
export function AuthenticatorSetup({ secret, uri }: { secret: string; uri: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    QRCode.toString(uri, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#000000', light: '#ffffff' } })
      .then((out) => live && setSvg(out))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [uri]);

  return (
    <div className="totp-setup">
      <ol className="totp-steps">
        <li>Open your authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy…).</li>
        <li>Choose to add an account, then scan this code.</li>
      </ol>
      {svg ? (
        <div
          className="totp-qr"
          role="img"
          aria-label="QR code for your authenticator app"
          data-testid="totp-qr"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : failed ? (
        <p className="hint">The QR code could not be drawn. Enter the key below instead.</p>
      ) : null}
      <details className="totp-manual">
        <summary>Can&apos;t scan? Enter the key instead</summary>
        <p className="mono" aria-label="Authenticator setup key" data-secret={secret}>
          {secret.replace(/(.{4})/g, '$1 ').trim()}
        </p>
        <p className="hint">
          Time-based, 6 digits, every 30 seconds. On the phone that has the app, you can also{' '}
          <a href={uri}>open the key in your authenticator app</a>.
        </p>
      </details>
    </div>
  );
}
