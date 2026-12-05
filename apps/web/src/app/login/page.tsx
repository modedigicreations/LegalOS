'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession, type SessionMode } from '@/lib/client/session';
import { Disclosure, Field, Loading, Notice, useAction } from '@/components/ui';

function LoginForm() {
  const params = useSearchParams();
  const router = useRouter();
  const { login, status, profile } = useSession();
  const [mode, setMode] = useState<SessionMode>(params.get('mode') === 'portal' ? 'PORTAL' : 'WORKSPACE');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const { busy, error, run, setError } = useAction();

  useEffect(() => {
    if (status === 'authenticated' && profile) {
      router.replace(profile.mode === 'PORTAL' ? '/portal' : '/workspace');
    }
  }, [status, profile, router]);

  if (status === 'loading') return <Loading />;

  return (
    <>
      <h1 id="main-heading">Sign in to LegalOS</h1>
      <div className="segmented" role="group" aria-label="Account type">
        {(['WORKSPACE', 'PORTAL'] as const).map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={mode === m}
            onClick={() => {
              setMode(m);
              setError(null);
            }}
          >
            {m === 'WORKSPACE' ? 'Firm workspace' : 'Client portal'}
          </button>
        ))}
      </div>
      <p className="hint">
        {mode === 'WORKSPACE'
          ? 'For partners, lawyers and staff of a firm or business.'
          : 'For clients and other parties a firm has invited to a matter.'}
      </p>

      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            try {
              await login({
                mode,
                email,
                password,
                totpCode: totpCode || undefined,
                tenantId: tenantId || undefined,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : '';
              if (/MFA_TOTP_REQUIRED/.test(msg)) {
                setNeedsCode(true);
                throw new Error('Enter the 6-digit code from your authenticator app.');
              }
              if (/MFA_TOTP_REPLAY_BLOCKED/.test(msg)) {
                throw new Error('That code was already used. Wait for the next code and try again.');
              }
              if (/MFA_TOTP_INVALID/.test(msg)) throw new Error('That authenticator code is not valid.');
              throw err;
            }
          });
        }}
      >
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Field label="Email">
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Password">
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {needsCode ? (
          <Field label="Authenticator code">
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              required
              autoFocus
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
            />
          </Field>
        ) : null}
        {mode === 'WORKSPACE' ? (
          <Disclosure summary="I belong to more than one workspace">
            <Field label="Workspace ID" hint="leave blank for your first workspace">
              <input value={tenantId} onChange={(e) => setTenantId(e.target.value.trim())} />
            </Field>
          </Disclosure>
        ) : null}
        <button type="submit" className="btn" disabled={busy} style={{ inlineSize: '100%' }}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      {mode === 'WORKSPACE' ? (
        <p>
          New firm or business? <Link href="/register">Create a workspace</Link>
        </p>
      ) : (
        <p className="hint">Portal accounts are created by the firm handling your matter.</p>
      )}
    </>
  );
}

export default function LoginPage() {
  return (
    <main id="main" className="auth-wrap">
      <Suspense fallback={<Loading />}>
        <LoginForm />
      </Suspense>
    </main>
  );
}
