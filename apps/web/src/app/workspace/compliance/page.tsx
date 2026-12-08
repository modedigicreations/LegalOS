'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CASH_LIMIT_BASIS, CONFLICT_DECISION_LABELS, type ComplianceSettings } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, formatMoney, toMinor, useAction, useApiQuery } from '@/components/ui';
import { ConflictCheckResult, RunConflictCheck, STATUS_BADGE, type ConflictCheckRow, type ConflictCheckView } from '@/components/compliance/ConflictCheck';

interface Overview {
  settings: ComplianceSettings;
  canManage: boolean;
  pendingChecks: number;
  cddGaps: Array<{ matterId: string; matterReference: string; matterTitle: string; client: string; cdd: { status: string; reviewDue: string } | null }>;
  highRisk: Array<{ client: string; id: string; pep: boolean; reviewDue: string; status: string; approvedBy: string | null }>;
  cashOverLimit: Array<{ id: string; matterId: string; matterReference: string; amountMinor: number; currency: string; date: string; from: string; note: string | null }>;
}

const GAP_LABEL: Record<string, string> = { AWAITING_APPROVAL: 'Awaiting approval', REVIEW_DUE: 'Review due' };

function Settings({ s, onDone }: { s: ComplianceSettings; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [require, setRequire] = useState(s.requireConflictCheck);
  const [ind, setInd] = useState(String(s.cashLimitIndividualMinor / 100));
  const [co, setCo] = useState(String(s.cashLimitCompanyMinor / 100));
  const [high, setHigh] = useState(String(s.cddReviewMonthsHigh));
  const [std, setStd] = useState(String(s.cddReviewMonthsStandard));
  return (
    <form
      data-testid="compliance-settings"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api('compliance/settings', {
            body: {
              requireConflictCheck: require,
              cashLimitIndividualMinor: toMinor(ind),
              cashLimitCompanyMinor: toMinor(co),
              cddReviewMonthsHigh: Number(high),
              cddReviewMonthsStandard: Number(std),
            },
          });
          await onDone();
          return 'Settings saved.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Check label="New matters need a cleared conflict check (run in the last 90 days) before they can be opened" checked={require} onChange={setRequire} />
      <div className="form-grid">
        <Field label="Cash limit: person (₦)">
          <input inputMode="decimal" required value={ind} onChange={(e) => setInd(e.target.value)} />
        </Field>
        <Field label="Cash limit: company (₦)">
          <input inputMode="decimal" required value={co} onChange={(e) => setCo(e.target.value)} />
        </Field>
        <Field label="Review high-risk clients every (months)">
          <input type="number" min={1} max={60} required value={high} onChange={(e) => setHigh(e.target.value)} />
        </Field>
        <Field label="Review other clients every (months)">
          <input type="number" min={1} max={120} required value={std} onChange={(e) => setStd(e.target.value)} />
        </Field>
      </div>
      <p className="hint">{CASH_LIMIT_BASIS}</p>
      <button className="btn" disabled={action.busy}>
        Save settings
      </button>
    </form>
  );
}

export default function CompliancePage() {
  const can = useCan();
  const { api } = useSession();
  const canSearch = can('conflict:search');
  const ov = useApiQuery<Overview>('compliance/overview');
  const checks = useApiQuery<{ checks: ConflictCheckRow[] }>(canSearch ? 'compliance/conflict-checks' : null);
  const [open, setOpen] = useState<ConflictCheckView | null>(null);
  const reload = async () => {
    await Promise.all([ov.reload(), canSearch ? checks.reload() : Promise.resolve()]);
  };
  const d = ov.data;
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Compliance</h1>
          <p>Conflict checks before new work, client due diligence, and cash over the legal limit.</p>
        </div>
      </div>
      {ov.error ? <Notice tone="error">{ov.error}</Notice> : null}
      {ov.loading && !d ? <Loading /> : null}
      {d ? (
        <div className="stats" data-testid="compliance-stats">
          <div className="stat">
            <div className="value">{d.pendingChecks}</div>
            <div className="label">Checks awaiting a decision</div>
          </div>
          <div className="stat">
            <div className="value">{d.cddGaps.length}</div>
            <div className="label">Clients needing due diligence</div>
          </div>
          <div className="stat">
            <div className="value">{d.highRisk.length}</div>
            <div className="label">High-risk clients</div>
          </div>
          <div className="stat">
            <div className="value">{d.cashOverLimit.length}</div>
            <div className="label">Cash receipts to review</div>
          </div>
        </div>
      ) : null}

      {canSearch ? (
        <section className="card" aria-labelledby="search-h">
          <h2 id="search-h">Conflict check</h2>
          <p className="hint">
            Searches every client, party, other side, contract counterparty, company, director, fee note and client money payer in the firm, and enquiries
            you declined. Spelling slips and titles like Chief or Ltd are allowed for.
            {d?.settings.requireConflictCheck ? ' The firm requires a cleared check before a new matter is opened.' : ''}
          </p>
          <RunConflictCheck
            onDone={async (c) => {
              setOpen(c);
              await reload();
            }}
          />
          {open ? (
            <ConflictCheckResult
              check={open}
              onChange={async (c) => {
                setOpen(c);
                await reload();
              }}
            />
          ) : null}
        </section>
      ) : null}

      {canSearch ? (
        <section className="card" aria-labelledby="checks-h" data-testid="conflict-list">
          <h2 id="checks-h">Recent checks</h2>
          {checks.data?.checks.length === 0 ? <Empty>No conflict checks yet.</Empty> : null}
          <ul className="list">
            {(checks.data?.checks ?? []).map((c) => (
              <li key={c.id}>
                <div className="money-row">
                  <div className="main">
                    <button type="button" className="linkish" onClick={() => void api<ConflictCheckView>(`compliance/conflict-checks/${c.id}`).then(setOpen)}>
                      {c.description}
                    </button>
                    <div className="meta">
                      {c.names.map((n) => n.name).join(', ')} · {c.createdBy} · {formatDate(c.createdAt)} · {c.hitCount} {c.hitCount === 1 ? 'match' : 'matches'}
                      {c.adverseCount ? `, ${c.adverseCount} adverse` : ''}
                      {c.usedForReference ? ` · opened ${c.usedForReference}` : c.usable ? ' · ready to open a matter' : ''}
                    </div>
                  </div>
                  <span className={`badge ${STATUS_BADGE[c.status]}`}>{CONFLICT_DECISION_LABELS[c.status]}</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {d ? (
        <>
          <section className="card" aria-labelledby="gaps-h" data-testid="cdd-gaps">
            <h2 id="gaps-h">Client due diligence to do</h2>
            {d.cddGaps.length === 0 ? <Empty>Every client on an open matter has current due diligence.</Empty> : null}
            <ul className="list">
              {d.cddGaps.map((g) => (
                <li key={`${g.matterId}-${g.client}`}>
                  <div className="money-row">
                    <div className="main">
                      <div className="title">{g.client}</div>
                      <div className="meta">
                        <Link href={`/workspace/matters/${g.matterId}?tab=compliance`}>
                          {g.matterReference} {g.matterTitle}
                        </Link>
                        {g.cdd?.status === 'REVIEW_DUE' ? ` · was due ${formatDate(g.cdd.reviewDue)}` : ''}
                      </div>
                    </div>
                    <span className={`badge ${g.cdd ? 'badge-warn' : 'badge-danger'}`}>{g.cdd ? (GAP_LABEL[g.cdd.status] ?? g.cdd.status) : 'Not done'}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="hr-h">
            <h2 id="hr-h">High-risk clients</h2>
            {d.highRisk.length === 0 ? <Empty>None recorded.</Empty> : null}
            <ul className="list">
              {d.highRisk.map((h) => (
                <li key={h.id}>
                  <div className="main">
                    <div className="title">
                      {h.client}
                      {h.pep ? ' · politically exposed' : ''}
                    </div>
                    <div className="meta">
                      Review by {formatDate(h.reviewDue)} · {h.approvedBy ? `approved by ${h.approvedBy}` : 'awaiting approval'}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="cashf-h" data-testid="cash-flags">
            <h2 id="cashf-h">Cash over the limit</h2>
            {d.cashOverLimit.length === 0 ? <Empty>No cash receipts over the limit.</Empty> : null}
            <ul className="list">
              {d.cashOverLimit.map((c) => (
                <li key={c.id} style={{ display: 'block' }}>
                  <div className="title">
                    {formatMoney(c.amountMinor, c.currency)} from {c.from}
                  </div>
                  <div className="meta">
                    <Link href={`/workspace/matters/${c.matterId}?tab=compliance`}>{c.matterReference}</Link> · {formatDate(c.date)}
                  </div>
                  {c.note ? <div className="meta">Why cash: {c.note}</div> : null}
                </li>
              ))}
            </ul>
            <p className="hint">
              LegalOS flags cash; it does not file reports. If something looks suspicious, your compliance officer decides whether to report it to the NFIU.
            </p>
          </section>

          {d.canManage ? (
            <section className="card" aria-labelledby="set-h">
              <h2 id="set-h">Settings</h2>
              <Disclosure summary="Firm compliance settings">
                <Settings s={d.settings} onDone={reload} />
              </Disclosure>
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
