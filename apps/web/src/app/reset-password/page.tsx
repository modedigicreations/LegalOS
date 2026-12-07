'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { BackHome } from '@/components/landing/SiteChrome';
import { Field, Loading, Notice, useAction } from '@/components/ui';
import { postPublic } from '@/lib/client/public-api';

type Check = { valid: boolean; mfaRequired: boolean };

/** The token arrives in the URL fragment (#token=…), which browsers never send to a server. */
function readToken(): string {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.replace(/^#/, '');
  return new URLSearchParams(hash).get('token') ?? '';
}

export default function ResetPasswordPage() {
  const [token, setToken] = useState<string | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, run, setError } = useAction();

  useEffect(() => {
    const t = readToken();
    setToken(t);
    // Keep the token out of history and screenshots once read.
    if (t) window.history.replaceState(null, '', window.location.pathname);
    if (!t) {
      setCheck({ valid: false, mfaRequired: false });
      return;
    }
    postPublic<Check>('auth/password/reset/check', { token: t })
      .then(setCheck)
      .catch(() => setCheck({ valid: false, mfaRequired: false }));
  }, []);

  return (
    <main id="main" className="auth-wrap">
      <BackHome />
      <h1 id="main-heading">Choose a new password</h1>
      {!check || token === null ? (
        <Loading label="Checking your link…" />
      ) : done ? (
        <div className="card">
          <Notice tone="ok">Your password has been changed and every device has been signed out.</Notice>
          <p>
            <Link href="/login" className="btn">
              Sign in
            </Link>
          </p>
        </div>
      ) : !check.valid ? (
        <div className="card">
          <Notice tone="error">This reset link has expired or was already used.</Notice>
          <p>
            <Link href="/forgot-password">Ask for a new link</Link>
          </p>
        </div>
      ) : (
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            if (password !== confirm) {
              setError('The two passwords don’t match.');
              return;
            }
            void run(async () => {
              try {
                await postPublic('auth/password/reset', {
                  token,
                  newPassword: password,
                  ...(check.mfaRequired ? { totpCode } : {}),
                });
                setDone(true);
              } catch (err) {
                const msg = err instanceof Error ? err.message : '';
                if (/RESET_LINK_INVALID/.test(msg)) {
                  setCheck({ valid: false, mfaRequired: false });
                  return;
                }
                if (/MFA_TOTP_REPLAY_BLOCKED/.test(msg)) throw new Error('That code was already used. Wait for the next code and try again.');
                if (/MFA_TOTP_(INVALID|REQUIRED)/.test(msg)) throw new Error('That authenticator code is not right.');
                throw err;
              }
            });
          }}
        >
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Field label="New password" hint="at least 12 characters">
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <Field label="Confirm new password">
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </Field>
          {check.mfaRequired ? (
            <Field label="Authenticator code" hint="from the app you use to sign in">
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                maxLength={6}
                required
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
              />
            </Field>
          ) : null}
          <button type="submit" className="btn" disabled={busy} style={{ inlineSize: '100%' }}>
            {busy ? 'Saving…' : 'Change password'}
          </button>
          {check.mfaRequired ? (
            <p className="hint">
              Lost your authenticator app? Ask your firm&apos;s managing partner, or email legal@modedigitalcreations.ng.
            </p>
          ) : null}
        </form>
      )}
    </main>
  );
}
