'use client';

import Link from 'next/link';
import { useState } from 'react';
import { BackHome } from '@/components/landing/SiteChrome';
import { Field, Notice, useAction } from '@/components/ui';
import { postPublic } from '@/lib/client/public-api';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const { busy, error, run } = useAction();

  return (
    <main id="main" className="auth-wrap">
      <BackHome />
      <h1 id="main-heading">Reset your password</h1>
      {sent ? (
        <div className="card">
          <Notice tone="ok">{sent}</Notice>
          <p className="hint">
            Check your inbox and spam folder. Didn&apos;t get it? Wait a few minutes before asking again.
          </p>
          <p>
            <Link href="/login">Back to sign in</Link>
          </p>
        </div>
      ) : (
        <>
          <p className="hint">
            Enter the email you sign in with. We&apos;ll email you a link to choose a new password. This works for firm
            staff, clients and platform administrators.
          </p>
          <form
            className="card"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const r = await postPublic<{ message: string }>('auth/password/forgot', { email });
                setSent(r.message);
              });
            }}
          >
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Field label="Email">
              <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <button type="submit" className="btn" disabled={busy} style={{ inlineSize: '100%' }}>
              {busy ? 'Sending…' : 'Email me a reset link'}
            </button>
          </form>
          <p>
            Remembered it? <Link href="/login">Sign in</Link>
          </p>
        </>
      )}
    </main>
  );
}
