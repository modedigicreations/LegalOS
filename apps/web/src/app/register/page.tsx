'use client';

import Link from 'next/link';
import { BackHome } from '@/components/landing/SiteChrome';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CurrencyCodeSchema,
  JurisdictionCodeSchema,
  LegalModuleSchema,
} from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { Check, Field, MultiCheck, Notice, Options, useAction } from '@/components/ui';

export default function RegisterPage() {
  const { register } = useSession();
  const router = useRouter();
  const [form, setForm] = useState({
    tenantName: '',
    tenantType: 'LAW_FIRM',
    jurisdiction: 'NG',
    defaultCurrency: 'NGN',
    adminFullName: '',
    adminEmail: '',
    adminPassword: '',
  });
  const [modules, setModules] = useState<string[]>(['PROPERTY']);
  const [stepUp, setStepUp] = useState(true);
  const [mfa, setMfa] = useState<{ totpSecretBase32: string; otpAuthUri: string } | null>(null);
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  if (mfa) {
    return (
      <main id="main" className="auth-wrap">
        <h1 id="main-heading">Workspace created</h1>
        <Notice tone="warn">
          Two-step sign-in is on for your account. Add this key to an authenticator app (Google
          Authenticator, Microsoft Authenticator, 1Password…) now. It is shown only once and you
          will need a code from it every time you sign in.
        </Notice>
        <div className="card">
          <h2>Setup key</h2>
          <p className="mono" aria-label="Authenticator setup key">
            {mfa.totpSecretBase32.replace(/(.{4})/g, '$1 ').trim()}
          </p>
          <h3>Setup link</h3>
          <p className="mono">{mfa.otpAuthUri}</p>
          <p className="hint">On a phone with an authenticator app installed, the link opens it directly.</p>
          <div className="row-actions">
            <a className="btn btn-secondary" href={mfa.otpAuthUri}>
              Open in authenticator
            </a>
            <button type="button" className="btn" onClick={() => router.replace('/workspace')}>
              I&apos;ve saved it — continue
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main id="main" className="auth-wrap">
      <BackHome />
      <h1 id="main-heading">Create a workspace</h1>
      <p className="hint">You&apos;ll be the managing partner and can invite your team afterwards.</p>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            if (form.adminPassword.length < 12) throw new Error('Use a password of at least 12 characters.');
            const result = await register({
              ...form,
              enabledModules: modules,
              requireMfaStepUp: stepUp,
            });
            setMfa(result.mfaProvisioning);
          });
        }}
      >
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Field label="Firm or business name">
          <input required minLength={2} value={form.tenantName} onChange={set('tenantName')} />
        </Field>
        <Field label="Type">
          <select value={form.tenantType} onChange={set('tenantType')}>
            <option value="LAW_FIRM">Law firm</option>
            <option value="BUSINESS">Business (in-house legal)</option>
          </select>
        </Field>
        <div className="form-grid">
          <Field label="Jurisdiction">
            <select value={form.jurisdiction} onChange={set('jurisdiction')}>
              <Options values={JurisdictionCodeSchema.options} labels={{ NG: 'Nigeria', GB: 'United Kingdom', KE: 'Kenya', ZA: 'South Africa', US: 'United States', GLOBAL: 'Global' }} />
            </select>
          </Field>
          <Field label="Currency">
            <select value={form.defaultCurrency} onChange={set('defaultCurrency')}>
              <Options values={CurrencyCodeSchema.options} labels={{ NGN: 'NGN', USD: 'USD', GBP: 'GBP', EUR: 'EUR' }} />
            </select>
          </Field>
        </div>
        <MultiCheck legend="Practice areas" options={LegalModuleSchema.options} value={modules} onChange={setModules} />
        <Field label="Your full name">
          <input required minLength={2} autoComplete="name" value={form.adminFullName} onChange={set('adminFullName')} />
        </Field>
        <Field label="Your email">
          <input type="email" required autoComplete="email" value={form.adminEmail} onChange={set('adminEmail')} />
        </Field>
        <Field label="Password" hint="at least 12 characters">
          <input
            type="password"
            required
            minLength={12}
            autoComplete="new-password"
            value={form.adminPassword}
            onChange={set('adminPassword')}
          />
        </Field>
        <Check
          label="Ask for an authenticator code before high-risk actions (verifying payments, milestones and AI reviews, sharing with clients, ethical walls)"
          checked={stepUp}
          onChange={setStepUp}
        />
        <p className="consent">
          By creating a workspace you agree to the <Link href="/terms">Terms of use</Link> and confirm you have read the{' '}
          <Link href="/privacy">Privacy policy</Link>.
        </p>
        <button type="submit" className="btn" disabled={busy || modules.length === 0} style={{ inlineSize: '100%' }}>
          {busy ? 'Creating…' : 'Create workspace'}
        </button>
      </form>
      <p>
        Already have an account? <Link href="/login">Sign in</Link>
      </p>
    </main>
  );
}
