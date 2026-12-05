'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Field, useAction } from './ui';
import { PasswordForm } from './PasswordForm';

export interface PlatformMe {
  id: string;
  email: string;
  fullName: string;
  mfaEnabled: boolean;
  mustChangePassword: boolean;
}

export function PlatformPasswordCard({ forced }: { forced?: boolean }) {
  return (
    <section className="card" aria-labelledby="pw-title">
      <h2 id="pw-title">{forced ? 'Change your initial password' : 'Change password'}</h2>
      {forced ? (
        <p>This account was created with a temporary password. Choose your own before doing anything else.</p>
      ) : null}
      <PasswordForm path="platform/password/change" />
    </section>
  );
}

/** Two-step enrolment: show a fresh setup key, then confirm with a code. */
export function PlatformMfaCard({ onEnabled }: { onEnabled: () => void }) {
  const { api } = useSession();
  const [setup, setSetup] = useState<{ totpSecretBase32: string; otpAuthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const action = useAction();
  return (
    <section className="card" aria-labelledby="mfa-title">
      <h2 id="mfa-title">Set up two-step sign-in</h2>
      <p>Platform administration needs an authenticator app (Google Authenticator, 1Password, Authy…).</p>
      <ActionStatus error={action.error} message={action.message} />
      {!setup ? (
        <button
          type="button"
          className="btn"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              setSetup(await api('platform/mfa/setup', { method: 'POST' }));
            })
          }
        >
          Show setup key
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              await api('platform/mfa/enable', { body: { totpCode: code } });
              onEnabled();
              return 'Two-step sign-in is on.';
            });
          }}
        >
          <p>Add this key to your authenticator app, then enter the 6-digit code it shows.</p>
          <p className="mono" aria-label="Authenticator setup key" data-secret={setup.totpSecretBase32}>
            {setup.totpSecretBase32.replace(/(.{4})/g, '$1 ').trim()}
          </p>
          <p className="hint">
            On a phone, <a href={setup.otpAuthUri}>open it in your authenticator app</a>.
          </p>
          <Field label="Authenticator code">
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            />
          </Field>
          <button className="btn" disabled={action.busy}>
            Turn on
          </button>
        </form>
      )}
    </section>
  );
}
