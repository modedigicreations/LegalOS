'use client';

import { AuthenticatorSetup } from '@/components/AuthenticatorSetup';

import { useState } from 'react';
import { LegalModuleSchema, StaffRoleSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan, useTenantOverview } from '@/lib/client/hooks';
import { ActionStatus, Disclosure, Field, Loading, Notice, Options, humanize, useAction } from '@/components/ui';

function InviteForm({ onDone }: { onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [f, setF] = useState({ fullName: '', email: '', staffRole: 'LAWYER', password: '' });
  const [secret, setSecret] = useState<{ email: string; key: string | null; uri: string | null; linked: boolean } | null>(null);
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  return (
    <>
      {secret ? (
        <Notice tone="warn">
          <strong>{secret.email}</strong>{' '}
          {secret.linked
            ? 'already had a LegalOS account and has been added to this workspace with their existing password.'
            : 'can now sign in with the temporary password you set.'}
          {secret.key && secret.uri ? (
            <>
              {' '}
              They need an authenticator app to sign in. Have them scan this code with it now, or send them the
              key privately. It is shown only once.
              <AuthenticatorSetup secret={secret.key} uri={secret.uri} />
            </>
          ) : null}
        </Notice>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            const res = await api<{
              email: string;
              totpSecretBase32: string | null;
              otpAuthUri: string | null;
              existingAccountLinked: boolean;
            }>(
              'auth/staff/invite',
              { body: f },
            );
            setSecret({ email: res.email, key: res.totpSecretBase32, uri: res.otpAuthUri, linked: res.existingAccountLinked });
            setF({ fullName: '', email: '', staffRole: f.staffRole, password: '' });
            await onDone();
          });
        }}
      >
        <ActionStatus error={action.error} message={action.message} />
        <div className="form-grid">
          <Field label="Full name">
            <input required minLength={2} value={f.fullName} onChange={set('fullName')} />
          </Field>
          <Field label="Email">
            <input type="email" required value={f.email} onChange={set('email')} />
          </Field>
          <Field label="Role">
            <select value={f.staffRole} onChange={set('staffRole')}>
              <Options values={StaffRoleSchema.options} />
            </select>
          </Field>
          <Field label="Temporary password" hint="12+ characters">
            <input type="password" required minLength={12} autoComplete="new-password" value={f.password} onChange={set('password')} />
          </Field>
        </div>
        <button className="btn" disabled={action.busy}>
          Add to workspace
        </button>
      </form>
    </>
  );
}

export default function TeamPage() {
  const can = useCan();
  const { api } = useSession();
  const { data, error, loading, reload } = useTenantOverview();
  const action = useAction();
  if (loading && !data) return <Loading />;
  const missing = LegalModuleSchema.options.filter((m) => !data?.enabledModules.includes(m));
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Team</h1>
          <p>{data?.tenant.name}</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {can('tenant:manage_security') ? (
        <Disclosure summary="Add a colleague">
          <InviteForm onDone={reload} />
        </Disclosure>
      ) : null}
      <section className="card">
        <h2>People</h2>
        <ul className="list">
          {(data?.staffRoster ?? []).map((s) => (
            <li key={s.id}>
              <div className="main">
                <div className="title">{s.full_name}</div>
                <div className="meta">{s.email}</div>
              </div>
              <div className="side">
                <span className="badge badge-info">{humanize(s.staff_role)}</span>
                {s.is_active ? null : <span className="badge">Inactive</span>}
              </div>
            </li>
          ))}
        </ul>
      </section>
      <section className="card">
        <h2>Practice areas</h2>
        <p>
          {(data?.enabledModules ?? []).map((m) => (
            <span key={m} className="badge badge-ok" style={{ marginInlineEnd: '0.375rem' }}>
              {humanize(m)}
            </span>
          ))}
        </p>
        <ActionStatus error={action.error} message={action.message} />
        {can('tenant:manage_modules') && missing.length ? (
          <div className="row-actions">
            {missing.map((m) => (
              <button
                key={m}
                className="btn btn-secondary btn-small"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await api('auth/tenant/modules', { body: { module: m } });
                    await reload();
                    return `${humanize(m)} turned on.`;
                  })
                }
              >
                Turn on {humanize(m)}
              </button>
            ))}
          </div>
        ) : null}
      </section>
    </>
  );
}
