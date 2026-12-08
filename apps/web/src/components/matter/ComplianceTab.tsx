'use client';

import { useState } from 'react';
import { CDD_ID_TYPES, CDD_ID_TYPE_LABELS, CDD_RISKS, CONFLICT_DECISION_LABELS } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, formatMoney, humanize, useAction, useApiQuery } from '@/components/ui';
import { ConflictCheckResult, RunConflictCheck, STATUS_BADGE, type ConflictCheckRow, type ConflictCheckView } from '@/components/compliance/ConflictCheck';
import type { TabProps } from './common';

interface Cdd {
  id: string;
  clientType: 'INDIVIDUAL' | 'COMPANY';
  idType: (typeof CDD_ID_TYPES)[number];
  idLast4: string;
  idDocument: { versionId: string; title: string } | null;
  verifiedOn: string;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  pep: boolean;
  pepNote: string | null;
  sourceOfFunds: string | null;
  beneficialOwners: Array<{ name: string; percent: number }>;
  notes: string | null;
  reviewDue: string;
  recordedBy: string;
  approvedBy: string | null;
  status: 'AWAITING_APPROVAL' | 'REVIEW_DUE' | 'CURRENT';
}

interface MatterCompliance {
  parties: Array<{ partyId: string; name: string; partyRole: string; cdd: Cdd | null; history: Cdd[] }>;
  cashReceipts: Array<{ id: string; amountMinor: number; currency: string; date: string; from: string; note: string | null; overLimit: boolean }>;
  checks: ConflictCheckRow[];
  documents: Array<{ versionId: string; title: string }>;
  canApproveHighRisk: boolean;
}

const CDD_STATUS: Record<Cdd['status'] | 'MISSING', { label: string; badge: string }> = {
  MISSING: { label: 'Not done', badge: 'badge-danger' },
  AWAITING_APPROVAL: { label: 'Awaiting approval', badge: 'badge-warn' },
  REVIEW_DUE: { label: 'Review due', badge: 'badge-warn' },
  CURRENT: { label: 'Current', badge: 'badge-ok' },
};

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

function CddForm({ matterId, partyId, documents, onDone }: { matterId: string; partyId: string; documents: MatterCompliance['documents']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [f, setF] = useState({
    clientType: 'INDIVIDUAL' as 'INDIVIDUAL' | 'COMPANY',
    idType: 'NIN' as (typeof CDD_ID_TYPES)[number],
    idNumberLast4: '',
    idDocumentVersionId: '',
    verifiedOn: lagosToday(),
    risk: 'LOW' as (typeof CDD_RISKS)[number],
    pepNote: '',
    sourceOfFunds: '',
    owners: '',
    notes: '',
  });
  const [pep, setPep] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  const risk = pep ? 'HIGH' : f.risk;
  return (
    <form
      data-testid="cdd-form"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const owners = f.owners
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .map((l) => {
              const m = /^(.*?)[\s,:-]+(\d{1,3}(?:\.\d+)?)\s*%?$/.exec(l);
              return m ? { name: m[1]!.trim(), percent: Number(m[2]) } : { name: l, percent: 0 };
            });
          const r = await api<{ reviewDue: string; needsApproval: boolean }>(`matters/${matterId}/parties/${partyId}/cdd`, {
            body: {
              clientType: f.clientType,
              idType: f.idType,
              idNumberLast4: f.idNumberLast4,
              idDocumentVersionId: f.idDocumentVersionId || undefined,
              verifiedOn: f.verifiedOn,
              risk,
              pep,
              pepNote: pep ? f.pepNote : undefined,
              sourceOfFunds: f.sourceOfFunds || undefined,
              beneficialOwners: owners,
              notes: f.notes || undefined,
            },
          });
          await onDone();
          return `Recorded. Review due ${formatDate(r.reviewDue)}.${r.needsApproval ? ' A partner or compliance officer other than you must approve this high-risk client.' : ''}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Client is">
          <select value={f.clientType} onChange={set('clientType')}>
            <option value="INDIVIDUAL">A person</option>
            <option value="COMPANY">A company or business</option>
          </select>
        </Field>
        <Field label="ID seen">
          <select value={f.idType} onChange={set('idType')}>
            {CDD_ID_TYPES.map((t) => (
              <option key={t} value={t}>
                {CDD_ID_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Last 4 characters of the ID number" hint="Never the full number">
          <input required pattern="[A-Za-z0-9]{2,4}" maxLength={4} value={f.idNumberLast4} onChange={set('idNumberLast4')} />
        </Field>
        <Field label="Copy of the ID (optional)" hint="Upload it to Documents first">
          <select value={f.idDocumentVersionId} onChange={set('idDocumentVersionId')}>
            <option value="">None</option>
            {documents.map((d) => (
              <option key={d.versionId} value={d.versionId}>
                {d.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Checked on">
          <input type="date" required max={lagosToday()} value={f.verifiedOn} onChange={set('verifiedOn')} />
        </Field>
        <Field label="Risk">
          <select value={risk} onChange={set('risk')} disabled={pep}>
            {CDD_RISKS.map((r) => (
              <option key={r} value={r}>
                {humanize(r)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Check label="Politically exposed person (holds or held public office, or is family or a close associate of one)" checked={pep} onChange={setPep} />
      <div className="form-grid">
        {pep ? (
          <Field label="Public position" className="span-2">
            <input required minLength={5} maxLength={500} value={f.pepNote} onChange={set('pepNote')} placeholder="Former commissioner for works, Ogun State" />
          </Field>
        ) : null}
        {risk === 'HIGH' ? (
          <Field label="Where the money comes from" className="span-2">
            <input required minLength={5} maxLength={500} value={f.sourceOfFunds} onChange={set('sourceOfFunds')} />
          </Field>
        ) : null}
        {f.clientType === 'COMPANY' ? (
          <Field label="Who owns or controls it" hint="One per line, with their share, e.g. Emeka Okoro 60%" className="span-2">
            <textarea rows={3} required value={f.owners} onChange={set('owners')} />
          </Field>
        ) : null}
        <Field label="Notes (optional)" className="span-2">
          <input maxLength={1000} value={f.notes} onChange={set('notes')} />
        </Field>
      </div>
      <button className="btn" disabled={action.busy}>
        Record due diligence
      </button>
    </form>
  );
}

function Approve({ matterId, cddId, onDone }: { matterId: string; cddId: string; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  return (
    <div>
      <ActionStatus error={action.error} message={action.message} />
      <button
        className="btn btn-small"
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            await api(`matters/${matterId}/cdd/${cddId}/approve`, { body: {} });
            await onDone();
            return 'Approved.';
          })
        }
      >
        Approve high-risk client
      </button>
    </div>
  );
}

function CddSummary({ c }: { c: Cdd }) {
  return (
    <>
      <div className="meta">
        {CDD_ID_TYPE_LABELS[c.idType]} ending {c.idLast4} · checked {formatDate(c.verifiedOn)} by {c.recordedBy} · {humanize(c.risk)} risk
        {c.pep ? ' · PEP' : ''} · review by {formatDate(c.reviewDue)}
      </div>
      {c.idDocument ? <div className="meta">Copy on file: {c.idDocument.title}</div> : null}
      {c.pepNote ? <div className="meta">Public position: {c.pepNote}</div> : null}
      {c.sourceOfFunds ? <div className="meta">Source of funds: {c.sourceOfFunds}</div> : null}
      {c.beneficialOwners.length ? <div className="meta">Owners: {c.beneficialOwners.map((o) => `${o.name} ${o.percent}%`).join(', ')}</div> : null}
      {c.approvedBy ? <div className="meta">Approved by {c.approvedBy}</div> : null}
      {c.notes ? <div className="meta">{c.notes}</div> : null}
    </>
  );
}

export function ComplianceTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<MatterCompliance>(`matters/${matterId}/compliance`);
  const [open, setOpen] = useState<ConflictCheckView | null>(null);
  const { api } = useSession();
  const d = q.data;
  if (q.error) return <Notice tone="error">{q.error}</Notice>;
  if (!d) return <Loading />;
  const canRecord = can('cdd:record');
  const canSearch = can('conflict:search');
  return (
    <>
      <section className="card" aria-labelledby="cdd-h" data-testid="cdd-section">
        <h2 id="cdd-h">Client due diligence</h2>
        <p className="hint">Check who the client is before you take their money. High-risk clients and politically exposed persons need a second person to approve.</p>
        {d.parties.length === 0 ? <Empty>Add the client on the People tab first.</Empty> : null}
        <ul className="list">
          {d.parties.map((p) => {
            const st = CDD_STATUS[p.cdd?.status ?? 'MISSING'];
            return (
              <li key={p.partyId} style={{ display: 'block' }}>
                <div className="money-row">
                  <div className="main">
                    <div className="title">{p.name}</div>
                    <div className="meta">{humanize(p.partyRole)}</div>
                    {p.cdd ? <CddSummary c={p.cdd} /> : null}
                  </div>
                  <span className={`badge ${st.badge}`}>{st.label}</span>
                </div>
                {p.cdd?.status === 'AWAITING_APPROVAL' && d.canApproveHighRisk ? <Approve matterId={matterId} cddId={p.cdd.id} onDone={q.reload} /> : null}
                {canRecord ? (
                  <Disclosure summary={p.cdd ? `Record a new check for ${p.name}` : `Record due diligence for ${p.name}`}>
                    <CddForm matterId={matterId} partyId={p.partyId} documents={d.documents} onDone={q.reload} />
                  </Disclosure>
                ) : null}
                {p.history.length ? (
                  <Disclosure summary={`Earlier checks (${p.history.length})`}>
                    {p.history.map((h) => (
                      <CddSummary key={h.id} c={h} />
                    ))}
                  </Disclosure>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="card" aria-labelledby="cc-h" data-testid="matter-conflicts">
        <h2 id="cc-h">Conflict checks</h2>
        <p className="hint">Search again when a new party joins: a buyer, a guarantor, the other side&apos;s company.</p>
        {d.checks.length === 0 ? <Empty>No conflict checks linked to this matter.</Empty> : null}
        <ul className="list">
          {d.checks.map((c) => (
            <li key={c.id}>
              <div className="money-row">
                <div className="main">
                  <button
                    type="button"
                    className="linkish"
                    onClick={() => void api<ConflictCheckView>(`compliance/conflict-checks/${c.id}`).then(setOpen)}
                  >
                    {c.description}
                  </button>
                  <div className="meta">
                    {c.names.map((n) => n.name).join(', ')} · {formatDate(c.createdAt)} · {c.hitCount} {c.hitCount === 1 ? 'match' : 'matches'}
                    {c.usedForMatterId === matterId ? ' · used to open this matter' : ''}
                  </div>
                </div>
                <span className={`badge ${STATUS_BADGE[c.status]}`}>{CONFLICT_DECISION_LABELS[c.status]}</span>
              </div>
            </li>
          ))}
        </ul>
        {open ? (
          <ConflictCheckResult
            check={open}
            onChange={async (c) => {
              setOpen(c);
              await q.reload();
            }}
          />
        ) : null}
        {canSearch ? (
          <Disclosure summary="Run a conflict check for this matter">
            <RunConflictCheck
              matterId={matterId}
              onDone={async (c) => {
                setOpen(c);
                await q.reload();
              }}
            />
          </Disclosure>
        ) : null}
      </section>

      <section className="card" aria-labelledby="cash-h" data-testid="matter-cash">
        <h2 id="cash-h">Cash received</h2>
        <p className="hint">Cash above ₦5m from a person (₦10m from a company) should go through a bank (Money Laundering (Prevention and Prohibition) Act 2022, s.2).</p>
        {d.cashReceipts.length === 0 ? <Empty>No cash recorded on this matter.</Empty> : null}
        <ul className="list">
          {d.cashReceipts.map((c) => (
            <li key={c.id} style={{ display: 'block' }}>
              <div className="money-row">
                <div className="main">
                  <div className="title">
                    {formatMoney(c.amountMinor, c.currency)} from {c.from}
                  </div>
                  <div className="meta">{formatDate(c.date)}</div>
                  {c.note ? <div className="meta">Why cash: {c.note}</div> : null}
                </div>
                {c.overLimit ? <span className="badge badge-warn">Over the cash limit</span> : null}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
