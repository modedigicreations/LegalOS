'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import { ActionStatus, Empty, Field, Notice, formatDate, humanize, useAction } from '@/components/ui';
import { PasswordForm } from '@/components/PasswordForm';
import { AuthenticatorSetup } from '@/components/AuthenticatorSetup';

function PhoneForm() {
  const { api } = useSession();
  const [phone, setPhone] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const res = await api<{ phoneE164: string | null }>('auth/profile/phone', {
            method: 'PATCH',
            body: { phoneE164: phone.trim() ? phone : null },
          });
          return res.phoneE164 ? `Reminders by SMS and WhatsApp will go to ${res.phoneE164}.` : 'Phone number removed.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Mobile number" hint="international format, e.g. +2348031234567">
        <input type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </Field>
      <button className="btn btn-secondary" disabled={action.busy}>
        Save number
      </button>
    </form>
  );
}

function EnableMfa() {
  const { api } = useSession();
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<{ totpSecretBase32: string; otpAuthUri: string } | null>(null);
  const action = useAction();
  const show = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api('auth/mfa/enable', { body: { totpCode: code } });
          return 'Two-step sign-in is on. You will need a code each time you sign in.';
        });
      }}
    >
      <ActionStatus error={show.error} message={null} />
      {setup ? (
        <AuthenticatorSetup secret={setup.totpSecretBase32} uri={setup.otpAuthUri} />
      ) : (
        <>
          <p>Scan a QR code with an authenticator app on your phone, then enter the 6-digit code it shows.</p>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={show.busy}
            onClick={() =>
              void show.run(async () => {
                setSetup(await api<{ totpSecretBase32: string; otpAuthUri: string }>('auth/mfa/setup', { method: 'GET' }));
              })
            }
          >
            Show QR code
          </button>
        </>
      )}
      <ActionStatus error={action.error} message={action.message} />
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
  );
}

function AuditCheck() {
  const { api } = useSession();
  const [result, setResult] = useState<{ verification: Row; recentEvents: Row[] } | null>(null);
  const action = useAction();
  return (
    <>
      <p>Every sensitive action is written to a hash-chained ledger. Checking it re-computes every link.</p>
      <ActionStatus error={action.error} message={null} />
      <button
        className="btn btn-secondary"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            setResult(await api('auth/security/audit-verify'));
          })
        }
      >
        {action.busy ? 'Checking…' : 'Check audit ledger'}
      </button>
      {result ? (
        <>
          <Notice tone={result.verification.valid ? 'ok' : 'error'}>
            {result.verification.valid
              ? `Ledger intact${result.verification.checkedCount !== undefined ? ` — ${result.verification.checkedCount} entries checked` : ''}.`
              : `Ledger broken at entry ${result.verification.brokenAtSeqNo ?? '?'}: ${result.verification.reason ?? ''}`}
          </Notice>
          <ul className="list">
            {result.recentEvents.slice(0, 15).map((ev) => (
              <li key={ev.seq_no}>
                <div className="main">
                  <div>
                    #{ev.seq_no} {humanize(ev.action)}
                  </div>
                  <div className="meta">
                    {humanize(ev.entity_type)} · {ev.actor_mode} · {formatDate(ev.occurred_at, true)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {result.recentEvents.length === 0 ? <Empty>No events yet.</Empty> : null}
        </>
      ) : null}
    </>
  );
}

export default function AccountPage() {
  const { profile } = useSession();
  const can = useCan();
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Security</h1>
          <p>
            {profile?.user.email} · {humanize(profile?.user.staffRole)}
          </p>
        </div>
      </div>
      <div className="grid grid-2">
        <section className="card">
          <h2>Password</h2>
          <PasswordForm path="auth/password/change" />
        </section>
        <div>
          <section className="card">
            <h2>Two-step sign-in</h2>
            {profile?.mfaEnabled ? <Notice tone="ok">On. You sign in with a code from your authenticator app.</Notice> : <EnableMfa />}
          </section>
          <section className="card">
            <h2>Reminders by SMS / WhatsApp</h2>
            <PhoneForm />
          </section>
          <section className="card">
            <h2>Workspace ID</h2>
            <p className="hint">Needed only if you belong to more than one workspace.</p>
            <p className="mono">{profile?.tenant?.id}</p>
          </section>
        </div>
      </div>
      {can('audit:verify') ? (
        <section className="card">
          <h2>Audit ledger</h2>
          <AuditCheck />
        </section>
      ) : null}
    </>
  );
}
