'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import {
  ActionStatus,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  formatDate,
  formatMoney,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { DecidePayout, EntryLine, type MoneyEntryView } from '@/components/matter/ClientMoneyTab';

interface AccountSummary {
  id: string;
  name: string;
  bankName: string;
  last4: string;
  currency: string;
  isActive: boolean;
  balanceMinor: number;
  pendingOutMinor: number;
  lastReconciliation: { periodEnd: string; differenceMinor: number } | null;
  reconciliationOverdue: boolean;
}

interface Overview {
  today: string;
  accounts: AccountSummary[];
  pending: Array<MoneyEntryView & { matter: { id: string; referenceCode: string; title: string } }>;
  matterBalances: Array<{
    matter: { id: string; referenceCode: string; title: string };
    bankAccountId: string;
    currency: string;
    balanceMinor: number;
    lastMovement: string;
    dormant: boolean;
  }>;
}

interface Preview {
  periodEnd: string;
  ledgerBalanceMinor: number;
  matters: Array<{ matterId: string; referenceCode: string; balanceMinor: number }>;
  history: Array<{
    id: string;
    periodEnd: string;
    statementBalanceMinor: number;
    ledgerBalanceMinor: number;
    differenceMinor: number;
    explanation: string | null;
    reconciledBy: string;
  }>;
}

/** "1,250,000.50" or "-50" → minor units; statement balances can be negative. */
function signedMinor(value: string): number {
  const n = Number(value.replace(/[,\s]/g, ''));
  if (!Number.isFinite(n)) throw new Error('Enter the closing balance shown on the bank statement.');
  return Math.round(n * 100);
}

function AddAccount({ onDone }: { onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [name, setName] = useState('Client Account');
  const [bank, setBank] = useState('');
  const [last4, setLast4] = useState('');
  const [currency, setCurrency] = useState('NGN');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api('client-money/accounts', { body: { name, bankName: bank, accountNumberLast4: last4, currency } });
          setBank('');
          setLast4('');
          await onDone();
          return 'Client account added.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Account name">
          <input required minLength={3} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Bank">
          <input required minLength={2} maxLength={120} value={bank} onChange={(e) => setBank(e.target.value)} placeholder="GTBank" />
        </Field>
        <Field label="Last 4 digits of the account number" hint="LegalOS never stores the full number">
          <input required inputMode="numeric" pattern="[0-9]{4}" maxLength={4} value={last4} onChange={(e) => setLast4(e.target.value)} />
        </Field>
        <Field label="Currency">
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="NGN">Naira (NGN)</option>
            <option value="USD">US dollar (USD)</option>
            <option value="GBP">Pound (GBP)</option>
            <option value="EUR">Euro (EUR)</option>
          </select>
        </Field>
      </div>
      <button className="btn" disabled={action.busy}>
        Add client account
      </button>
    </form>
  );
}

function Reconcile({ account, today, onDone }: { account: AccountSummary; today: string; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [periodEnd, setPeriodEnd] = useState(today);
  const [statement, setStatement] = useState('');
  const [why, setWhy] = useState('');
  const preview = useApiQuery<Preview>(periodEnd ? `client-money/accounts/${account.id}/reconciliation` : null, { periodEnd });
  let difference: number | null = null;
  try {
    if (statement && preview.data) difference = signedMinor(statement) - preview.data.ledgerBalanceMinor;
  } catch {
    difference = null;
  }
  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            const r = await api<{ differenceMinor: number }>(`client-money/accounts/${account.id}/reconciliations`, {
              body: { periodEnd, statementBalanceMinor: signedMinor(statement), explanation: why || undefined },
            });
            setStatement('');
            setWhy('');
            await Promise.all([onDone(), preview.reload()]);
            return r.differenceMinor === 0
              ? `Reconciled to ${formatDate(periodEnd)}: the statement agrees with the ledger.`
              : `Reconciled to ${formatDate(periodEnd)} with a difference of ${formatMoney(r.differenceMinor, account.currency)}, explained.`;
          });
        }}
      >
        <ActionStatus error={action.error} message={action.message} />
        <div className="form-grid">
          <Field label="Statement date">
            <input type="date" required max={today} value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} />
          </Field>
          <Field label={`Closing balance on the statement (${account.currency})`}>
            <input required inputMode="decimal" value={statement} onChange={(e) => setStatement(e.target.value)} />
          </Field>
        </div>
        {preview.data ? (
          <div className="next-date" data-testid="rec-preview">
            <div className="title">Ledger on {formatDate(periodEnd)}: {formatMoney(preview.data.ledgerBalanceMinor, account.currency)}</div>
            {difference !== null ? (
              <div className={difference === 0 ? 'meta' : 'error-text'}>
                {difference === 0 ? 'The statement agrees with the ledger.' : `Difference: ${formatMoney(difference, account.currency)}`}
              </div>
            ) : null}
            <ul className="meta">
              {preview.data.matters.map((m) => (
                <li key={m.matterId}>
                  {m.referenceCode}: {formatMoney(m.balanceMinor, account.currency)}
                </li>
              ))}
            </ul>
          </div>
        ) : preview.loading ? (
          <Loading />
        ) : preview.error ? (
          <Notice tone="error">{preview.error}</Notice>
        ) : null}
        {difference !== null && difference !== 0 ? (
          <Field label="Explain the difference" hint="e.g. uncleared cheque, bank charges to recover from the office account">
            <textarea required minLength={10} maxLength={2000} value={why} onChange={(e) => setWhy(e.target.value)} />
          </Field>
        ) : null}
        <button className="btn" disabled={action.busy}>
          Sign off this reconciliation
        </button>
      </form>
      {preview.data?.history.length ? (
        <>
          <h3>Earlier reconciliations</h3>
          <ul className="list">
            {preview.data.history.map((h) => (
              <li key={h.id}>
                <div className="main">
                  <div className="title">{formatDate(h.periodEnd)}</div>
                  <div className="meta">
                    Statement {formatMoney(h.statementBalanceMinor, account.currency)} · ledger{' '}
                    {formatMoney(h.ledgerBalanceMinor, account.currency)} · by {h.reconciledBy}
                    {h.explanation ? ` · ${h.explanation}` : ''}
                  </div>
                </div>
                <span className={`badge ${h.differenceMinor === 0 ? 'badge-ok' : 'badge-warn'}`}>
                  {h.differenceMinor === 0 ? 'Agrees' : formatMoney(h.differenceMinor, account.currency)}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}

function CloseAccount({ account, onDone }: { account: AccountSummary; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      <button
        type="button"
        className="btn btn-secondary btn-small"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            await api(`client-money/accounts/${account.id}/close`, { body: {} });
            await onDone();
            return `${account.name} closed.`;
          })
        }
      >
        Close this account in LegalOS
      </button>
    </>
  );
}

export default function ClientMoneyPage() {
  const can = useCan();
  const { data, error, loading, reload } = useApiQuery<Overview>('client-money');
  const canReconcile = can('client_money:reconcile');
  const canApprove = can('client_money:approve');
  const totals = new Map<string, number>();
  for (const a of data?.accounts ?? []) totals.set(a.currency, (totals.get(a.currency) ?? 0) + a.balanceMinor);
  const dormant = data?.matterBalances.filter((b) => b.dormant) ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Client money</h1>
          <p>Money the firm holds for clients, matter by matter, and the bank accounts it sits in.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <div className="stats stats-money">
            {[...totals].map(([currency, total]) => (
              <div key={currency} className="stat">
                <span className="value" data-testid="cm-firm-total">
                  {formatMoney(total, currency)}
                </span>
                <span className="label">Held for clients ({currency})</span>
              </div>
            ))}
            <div className="stat">
              <span className="value">{data.pending.length}</span>
              <span className="label">Payouts waiting for approval</span>
            </div>
          </div>

          {data.pending.length ? (
            <section className="card card-warn" aria-labelledby="cm-approve-h">
              <h2 id="cm-approve-h">Waiting for approval</h2>
              <ul className="list">
                {data.pending.map((e) => (
                  <li key={e.id} style={{ display: 'block' }}>
                    <p className="meta">
                      <Link href={`/workspace/matters/${e.matter.id}?tab=money`}>
                        {e.matter.referenceCode} · {e.matter.title}
                      </Link>
                    </p>
                    <div className="money-row">
                      <EntryLine entry={e} />
                    </div>
                    {canApprove ? <DecidePayout matterId={e.matter.id} entry={e} onDone={reload} /> : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="card" aria-labelledby="cm-accounts-h">
            <h2 id="cm-accounts-h">Client bank accounts</h2>
            {data.accounts.length === 0 ? (
              <Empty>No client account yet. Add the bank account you keep client money in, separate from the office account.</Empty>
            ) : null}
            <ul className="list">
              {data.accounts.map((a) => (
                <li key={a.id} style={{ display: 'block' }}>
                  <div className="money-row">
                    <div className="main">
                      <div className="title">
                        {a.name} · {a.bankName} ••{a.last4}
                      </div>
                      <div className="meta">
                        Holds {formatMoney(a.balanceMinor, a.currency)}
                        {a.pendingOutMinor ? ` · ${formatMoney(a.pendingOutMinor, a.currency)} waiting to go out` : ''}
                        {' · '}
                        {a.lastReconciliation
                          ? `last reconciled to ${formatDate(a.lastReconciliation.periodEnd)}`
                          : 'never reconciled'}
                      </div>
                    </div>
                    {!a.isActive ? (
                      <span className="badge">Closed</span>
                    ) : a.reconciliationOverdue ? (
                      <span className="badge badge-warn">Reconciliation due</span>
                    ) : a.lastReconciliation ? (
                      <span className="badge badge-ok">Reconciled</span>
                    ) : null}
                  </div>
                  {canReconcile && a.isActive ? (
                    <Disclosure summary={`Reconcile ${a.name} against the bank statement`}>
                      <Reconcile account={a} today={data.today} onDone={reload} />
                    </Disclosure>
                  ) : null}
                  {canReconcile && a.isActive && a.balanceMinor === 0 && a.pendingOutMinor === 0 ? (
                    <Disclosure summary="Close">
                      <CloseAccount account={a} onDone={reload} />
                    </Disclosure>
                  ) : null}
                </li>
              ))}
            </ul>
            {canReconcile ? (
              <Disclosure summary="Add a client bank account">
                <AddAccount onDone={reload} />
              </Disclosure>
            ) : null}
            <p className="hint">Reconcile each client account to the bank statement at least once a month.</p>
          </section>

          <section className="card" aria-labelledby="cm-matters-h">
            <h2 id="cm-matters-h">Balances by matter</h2>
            {data.matterBalances.length === 0 ? <Empty>No client money held at the moment.</Empty> : null}
            {dormant.length ? (
              <Notice tone="warn">
                {dormant.length} balance{dormant.length === 1 ? ' has' : 's have'} not moved for over a year. Return the
                money to the client or get their instructions.
              </Notice>
            ) : null}
            <ul className="list">
              {data.matterBalances.map((b) => {
                const a = data.accounts.find((x) => x.id === b.bankAccountId);
                return (
                  <li key={`${b.matter.id}-${b.bankAccountId}`}>
                    <div className="main">
                      <div className="title">
                        <Link href={`/workspace/matters/${b.matter.id}?tab=money`}>
                          {b.matter.referenceCode} · {b.matter.title}
                        </Link>
                      </div>
                      <div className="meta">
                        {formatMoney(b.balanceMinor, b.currency)} in {a?.name ?? 'client account'} · last movement{' '}
                        {formatDate(b.lastMovement)}
                      </div>
                    </div>
                    {b.dormant ? <span className="badge badge-warn">Dormant</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
