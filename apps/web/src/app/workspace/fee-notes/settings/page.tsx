'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { OfficeBankAccount, ScaleFee } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, formatMoney, toMinor, useAction, useApiQuery } from '@/components/ui';

interface Settings {
  prefix: string;
  vatRegistered: boolean;
  vatRateBp: number;
  tin: string | null;
  whtRateBp: number;
  defaultDueDays: number;
  paymentInstructions: string | null;
  scales: ScaleFee[];
  bankAccounts: OfficeBankAccount[];
  bankAccountsChangedAt: string | null;
  paystack: { configured: boolean; keyHint: string | null };
}

const pctToBp = (v: string) => Math.round(Number(v) * 100);
const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'scale';

function SettingsForm({ s, canManage, onDone }: { s: Settings; canManage: boolean; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [prefix, setPrefix] = useState(s.prefix);
  const [vat, setVat] = useState(s.vatRegistered);
  const [vatRate, setVatRate] = useState(String(s.vatRateBp / 100));
  const [tin, setTin] = useState(s.tin ?? '');
  const [wht, setWht] = useState(String(s.whtRateBp / 100));
  const [due, setDue] = useState(String(s.defaultDueDays));
  const [instructions, setInstructions] = useState(s.paymentInstructions ?? '');
  const [scales, setScales] = useState<ScaleFee[]>(s.scales);
  const [scaleName, setScaleName] = useState('');
  const [scaleRate, setScaleRate] = useState('');
  const [scaleMin, setScaleMin] = useState('');
  useEffect(() => setScales(s.scales), [s.scales]);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api('fee-notes/settings', {
            body: {
              prefix: prefix.trim().toUpperCase(),
              vatRegistered: vat,
              vatRateBp: pctToBp(vatRate),
              tin: tin || undefined,
              whtRateBp: pctToBp(wht),
              defaultDueDays: Number(due),
              paymentInstructions: instructions || undefined,
              scales,
            },
          });
          await onDone();
          return 'Fee note settings saved.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <fieldset disabled={!canManage} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <Field label="Number prefix" hint="Fee notes are numbered e.g. FN/2026/0001">
            <input required maxLength={12} value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          </Field>
          <Field label="Days to pay">
            <input type="number" min={0} max={120} value={due} onChange={(e) => setDue(e.target.value)} />
          </Field>
          <Field label="Firm TIN (optional)">
            <input maxLength={40} value={tin} onChange={(e) => setTin(e.target.value)} />
          </Field>
          <Field label="VAT rate (%)" hint="7.5% since February 2020">
            <input inputMode="decimal" value={vatRate} onChange={(e) => setVatRate(e.target.value)} disabled={!vat} />
          </Field>
          <Field label="WHT rate on fees (%)" hint="What company clients deduct. Confirm the current rate with your tax adviser.">
            <input inputMode="decimal" value={wht} onChange={(e) => setWht(e.target.value)} />
          </Field>
          <Field
            label="Other payment notes (optional)"
            className="span-2"
            hint="Printed under the bank account on every fee note, e.g. cheques payable to the firm, or the firm's address for drafts"
          >
            <textarea rows={3} maxLength={1000} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
          </Field>
        </div>
        <Check label="The firm is registered for VAT (charge VAT on fees)" checked={vat} onChange={setVat} />

        <h3>Scale fees</h3>
        <p className="hint">
          Percentage fees on the consideration, e.g. from the Remuneration Order your firm applies. LegalOS works out the
          fee from a property matter&apos;s agreed price; check the rates against the current Order before relying on them.
        </p>
        <ul className="list">
          {scales.map((sc) => (
            <li key={sc.id}>
              <div className="main">
                <div className="title">
                  {sc.name} · {sc.rateBp / 100}%
                </div>
                <div className="meta">
                  {sc.minimumMinor ? `Minimum ${formatMoney(sc.minimumMinor)}` : 'No minimum'}
                  {sc.note ? ` · ${sc.note}` : ''}
                </div>
              </div>
              {canManage ? (
                <button type="button" className="btn btn-secondary btn-small" onClick={() => setScales(scales.filter((x) => x.id !== sc.id))}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
        {canManage ? (
          <Disclosure summary="Add a scale">
            <div className="form-grid">
              <Field label="Scale name">
                <input maxLength={120} value={scaleName} onChange={(e) => setScaleName(e.target.value)} placeholder="Sale or purchase of land" />
              </Field>
              <Field label="Rate (%)">
                <input inputMode="decimal" value={scaleRate} onChange={(e) => setScaleRate(e.target.value)} />
              </Field>
              <Field label="Minimum fee (optional)">
                <input inputMode="decimal" value={scaleMin} onChange={(e) => setScaleMin(e.target.value)} />
              </Field>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => {
                const rate = pctToBp(scaleRate);
                if (scaleName.trim().length < 3 || !rate) {
                  action.setError('Give the scale a name and a rate.');
                  return;
                }
                let id = slug(scaleName);
                while (scales.some((x) => x.id === id)) id = `${id.slice(0, 36)}-${Math.floor(Math.random() * 999)}`;
                setScales([...scales, { id, name: scaleName.trim(), rateBp: rate, minimumMinor: scaleMin ? toMinor(scaleMin) : 0 }]);
                setScaleName('');
                setScaleRate('');
                setScaleMin('');
              }}
            >
              Add scale (then save)
            </button>
          </Disclosure>
        ) : null}
        {canManage ? (
          <button className="btn" disabled={action.busy}>
            Save settings
          </button>
        ) : null}
      </fieldset>
    </form>
  );
}

/** The firm's office account(s) clients pay fee notes into. */
function BankAccounts({ s, canChange, onDone }: { s: Settings; canChange: boolean; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [bank, setBank] = useState('');
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [currency, setCurrency] = useState('NGN');
  const save = (accounts: OfficeBankAccount[], done: string) =>
    action.run(async () => {
      await api('fee-notes/settings/bank-accounts', { body: { accounts } });
      await onDone();
      return done;
    });
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      {s.bankAccounts.length === 0 ? (
        <Empty>No bank account yet. Fee notes won&apos;t tell clients where to pay until you add one.</Empty>
      ) : (
        <ul className="list" data-testid="office-accounts">
          {s.bankAccounts.map((a) => (
            <li key={a.id}>
              <div className="main">
                <div className="title">
                  {a.bankName} · <span className="mono">{a.accountNumber}</span>
                </div>
                <div className="meta">
                  {a.accountName} · {a.currency}
                </div>
              </div>
              {canChange ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={action.busy}
                  onClick={() =>
                    void save(
                      s.bankAccounts.filter((x) => x.id !== a.id),
                      `${a.bankName} account removed. Fee notes already issued keep the details they were sent with.`,
                    )
                  }
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {s.bankAccountsChangedAt ? <p className="hint">Last changed {formatDate(s.bankAccountsChangedAt)}.</p> : null}
      {canChange ? (
        <Disclosure summary="Add a bank account">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const accountNumber = number.replace(/\s+/g, '');
              let id = `${bank}-${accountNumber.slice(-4)}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
              if (!id) id = `account-${accountNumber.slice(-4)}`;
              void save(
                [...s.bankAccounts, { id, bankName: bank.trim(), accountName: name.trim(), accountNumber, currency }],
                `${bank.trim()} account saved. New fee notes will show it.`,
              ).then((ok) => {
                if (ok) {
                  setBank('');
                  setName('');
                  setNumber('');
                }
              });
            }}
          >
            <div className="form-grid">
              <Field label="Bank">
                <input required minLength={2} maxLength={80} value={bank} onChange={(e) => setBank(e.target.value)} placeholder="e.g. GTBank" />
              </Field>
              <Field label="Account name">
                <input required minLength={2} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Account number" hint="10 digits for a naira account">
                <input required inputMode="numeric" maxLength={34} value={number} onChange={(e) => setNumber(e.target.value)} />
              </Field>
              <Field label="Currency">
                <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {['NGN', 'USD', 'GBP', 'EUR'].map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </Field>
            </div>
            <button className="btn btn-small" disabled={action.busy}>
              Save bank account
            </button>
          </form>
        </Disclosure>
      ) : (
        <p className="hint">Only the managing partner can change these.</p>
      )}
    </>
  );
}

function PaystackKey({ s, onDone }: { s: Settings; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [key, setKey] = useState('');
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      <p>{s.paystack.configured ? `Connected: ${s.paystack.keyHint}.` : 'Not connected.'}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            const r = await api<{ keyHint: string }>('fee-notes/settings/paystack', { body: { secretKey: key.trim() } });
            setKey('');
            await onDone();
            return `Paystack connected (${r.keyHint}).`;
          });
        }}
      >
        <Field
          label="Paystack secret key"
          hint="From Paystack: Settings → API Keys & Webhooks. It is stored encrypted and never shown again."
        >
          <input type="password" autoComplete="off" required value={key} onChange={(e) => setKey(e.target.value)} />
        </Field>
        <div className="money-row" style={{ justifyContent: 'flex-start' }}>
          <button className="btn btn-small" disabled={action.busy}>
            {s.paystack.configured ? 'Replace key' : 'Connect Paystack'}
          </button>
          {s.paystack.configured ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await api('fee-notes/settings/paystack', { method: 'DELETE' });
                  await onDone();
                  return 'Paystack disconnected.';
                })
              }
            >
              Disconnect
            </button>
          ) : null}
        </div>
      </form>
    </>
  );
}

export default function FeeNoteSettingsPage() {
  const can = useCan();
  const { data, error, loading, reload } = useApiQuery<Settings>('fee-notes/settings');
  const { profile } = useSession();
  return (
    <>
      <p className="crumbs">
        <Link href="/workspace/fee-notes">← Fee notes</Link>
      </p>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Fee note settings</h1>
          <p>How {profile?.tenant?.name ?? 'the firm'} numbers its fee notes, charges VAT and gets paid.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <section className="card">
            <h2>Billing</h2>
            <SettingsForm s={data} canManage={can('fee:manage')} onDone={reload} />
          </section>
          <section className="card" aria-labelledby="pay-h">
            <h2 id="pay-h">Where clients pay</h2>
            <p className="hint">
              The firm&apos;s office account (not the client account). It is printed on every fee note with the note number to
              quote. Clients tell you on their portal when they have paid, and you confirm it against your bank statement.
              Changing these details asks for your authenticator code and is recorded in the audit ledger, because a swapped
              account number is how fee payments get stolen.
            </p>
            <BankAccounts s={data} canChange={can('tenant:manage_security')} onDone={reload} />
          </section>
          <section className="card">
            <Disclosure summary={data.paystack.configured ? `Card payments (Paystack): ${data.paystack.keyHint}` : 'Optional: card payments with Paystack'}>
              <p className="hint">
                Not needed to get paid. Bank transfer works without it. Paystack adds a &ldquo;Pay by card&rdquo; button to the
                client portal, but the firm must first open a Paystack business account and pass Paystack&apos;s checks (CAC
                documents, directors&apos; ID, a settlement account). When that is done, paste the secret key here and set
                the webhook URL in Paystack to the LegalOS API address followed by{' '}
                <code style={{ overflowWrap: 'anywhere' }}>/api/v1/webhooks/paystack</code>.
              </p>
              {can('tenant:manage_security') ? (
                <PaystackKey s={data} onDone={reload} />
              ) : (
                <p>{data.paystack.configured ? `Connected: ${data.paystack.keyHint}.` : 'Not connected.'}</p>
              )}
            </Disclosure>
          </section>
        </>
      ) : null}
    </>
  );
}
