'use client';

import { useState } from 'react';
import { FEE_STATUS_TRANSITIONS, type FeeStatus } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  StatusBadge,
  formatDate,
  formatMoney,
  humanize,
  toMinor,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { VersionSelect, type Dossier, type TabProps } from './common';
import { FeeNotesSection, type MatterFeeNotes } from './FeeNotesSection';
import { computeScaleFee, type ScaleFee } from '@legalos/contracts';

interface FeesResponse {
  currency: string;
  totals: Record<string, number>;
  entries: Row[];
}

function RecordFee({ matterId, dossier, scales, onDone }: { matterId: string; dossier: Dossier; scales: ScaleFee[]; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [type, setType] = useState<'TIME' | 'FIXED_FEE' | 'DISBURSEMENT'>('TIME');
  const [description, setDescription] = useState('');
  const [workDate, setWorkDate] = useState(() => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10));
  const [hours, setHours] = useState('');
  const [rate, setRate] = useState('');
  const [amount, setAmount] = useState('');
  const [receipt, setReceipt] = useState('');
  const [billable, setBillable] = useState(true);
  const consideration = Number(dossier.propertyTransaction?.agreed_purchase_price_minor ?? 0);
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const base = { entryType: type, description, workDate, billable };
          let body: Record<string, unknown>;
          if (type === 'TIME') {
            const minutes = Math.round(Number(hours) * 60);
            if (!minutes || minutes < 1) throw new Error('Enter the time spent in hours, e.g. 1.5.');
            body = { ...base, minutes, hourlyRateMinor: toMinor(rate || '0') };
          } else {
            body = { ...base, amountMinor: toMinor(amount) };
            if (type === 'DISBURSEMENT' && receipt) body.receiptDocumentVersionId = receipt;
          }
          await api(`matters/${matterId}/fees`, { body });
          setDescription('');
          setHours('');
          setAmount('');
          await onDone();
          return 'Recorded.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Kind">
          <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
            <option value="TIME">Time</option>
            <option value="FIXED_FEE">Fixed fee</option>
            <option value="DISBURSEMENT">Disbursement (expense)</option>
          </select>
        </Field>
        <Field label="Date">
          <input type="date" required value={workDate} onChange={(e) => setWorkDate(e.target.value)} />
        </Field>
        <Field label="Description" className="span-2">
          <input required minLength={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {type === 'TIME' ? (
          <>
            <Field label="Hours">
              <input required inputMode="decimal" value={hours} onChange={(e) => setHours(e.target.value)} placeholder="1.5" />
            </Field>
            <Field label={`Hourly rate (${dossier.matter.currency})`}>
              <input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field label={`Amount (${dossier.matter.currency})`}>
            <input required inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
        )}
        {type === 'FIXED_FEE' && scales.length && consideration ? (
          <Field label="Use a scale" hint={`On the agreed price of ${formatMoney(consideration, dossier.matter.currency)}`}>
            <select
              value=""
              onChange={(e) => {
                const sc = scales.find((x) => x.id === e.target.value);
                if (!sc) return;
                setAmount((computeScaleFee(consideration, sc) / 100).toFixed(2));
                if (!description) setDescription(`Professional fees: ${sc.name} (${sc.rateBp / 100}% scale)`);
              }}
            >
              <option value="">Choose a scale…</option>
              {scales.map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.name} · {sc.rateBp / 100}%
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {type === 'DISBURSEMENT' ? (
          <VersionSelect dossier={dossier} value={receipt} onChange={setReceipt} label="Receipt" />
        ) : null}
      </div>
      <Check label="Billable to the client" checked={billable} onChange={setBillable} />
      <button className="btn" disabled={action.busy}>
        Record
      </button>
    </form>
  );
}

function StatusChanger({ matterId, entry, onDone }: { matterId: string; entry: Row; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const next = FEE_STATUS_TRANSITIONS[entry.status as FeeStatus] ?? [];
  const [status, setStatus] = useState<string>(next[0] ?? '');
  const [invoice, setInvoice] = useState<string>(entry.invoiceReference ?? '');
  const action = useAction();
  if (!next.length) return null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/fees/${entry.id}/status`, {
            method: 'PATCH',
            body: { status, invoiceReference: status === 'INVOICED' ? invoice : undefined },
          });
          await onDone();
        });
      }}
      style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'flex-end', marginBlockStart: '0.5rem' }}
    >
      <ActionStatus error={action.error} message={null} />
      <select aria-label="New status" value={status} onChange={(e) => setStatus(e.target.value)} style={{ inlineSize: 'auto' }}>
        {next.map((s) => (
          <option key={s} value={s}>
            {humanize(s)}
          </option>
        ))}
      </select>
      {status === 'INVOICED' ? (
        <input
          aria-label="Invoice reference"
          placeholder="Invoice no."
          required
          value={invoice}
          onChange={(e) => setInvoice(e.target.value)}
          style={{ inlineSize: '10rem' }}
        />
      ) : null}
      <button className="btn btn-secondary btn-small" disabled={action.busy}>
        Update
      </button>
    </form>
  );
}

export function FeesTab({ matterId, dossier }: TabProps) {
  const can = useCan();
  const fees = useApiQuery<FeesResponse>(can('fee:read') ? `matters/${matterId}/fees` : null);
  const feeNotes = useApiQuery<MatterFeeNotes>(can('fee:read') ? `matters/${matterId}/fee-notes` : null);
  const settings = useApiQuery<{ scales: ScaleFee[] }>(can('fee:read') ? 'fee-notes/settings' : null);
  const onNote = new Set((feeNotes.data?.notes ?? []).filter((n) => n.status !== 'CANCELLED').map((n) => n.number));
  if (!can('fee:read')) return <Notice tone="warn">Your role can&apos;t see fees.</Notice>;
  const cur = fees.data?.currency ?? dossier.matter.currency;
  const t = fees.data?.totals;
  return (
    <>
      {t ? (
        <div className="stats">
          <div className="stat">
            <span className="value">{formatMoney(t.UNBILLED, cur)}</span>
            <span className="label">Unbilled</span>
          </div>
          <div className="stat">
            <span className="value">{formatMoney(t.INVOICED, cur)}</span>
            <span className="label">Invoiced</span>
          </div>
          <div className="stat">
            <span className="value">{formatMoney(t.PAID, cur)}</span>
            <span className="label">Paid</span>
          </div>
          <div className="stat">
            <span className="value">{((t.billableMinutes ?? 0) / 60).toFixed(1)}h</span>
            <span className="label">Billable time</span>
          </div>
        </div>
      ) : null}
      {can('fee:record') ? (
        <Disclosure summary="Record time or a fee">
          <RecordFee
            matterId={matterId}
            dossier={dossier}
            scales={settings.data?.scales ?? []}
            onDone={async () => {
              await Promise.all([fees.reload(), feeNotes.reload()]);
            }}
          />
        </Disclosure>
      ) : null}
      <FeeNotesSection matterId={matterId} dossier={dossier} query={feeNotes} onChange={fees.reload} />
      <section className="card">
        <h2>Entries</h2>
        {fees.error ? <Notice tone="error">{fees.error}</Notice> : null}
        {fees.loading && !fees.data ? <Loading /> : null}
        {fees.data && fees.data.entries.length === 0 ? <Empty>Nothing recorded yet.</Empty> : null}
        <ul className="list">
          {(fees.data?.entries ?? []).map((e) => (
            <li key={e.id} style={{ display: 'block' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div className="main">
                  <div className="title">
                    {e.description} — {formatMoney(e.amountMinor, e.currency)}
                  </div>
                  <div className="meta">
                    {humanize(e.entryType)} · {formatDate(e.workDate)}
                    {e.minutes ? ` · ${(e.minutes / 60).toFixed(2)}h` : ''}
                    {e.billable ? '' : ' · non-billable'}
                    {e.invoiceReference ? ` · invoice ${e.invoiceReference}` : ''} · {e.recordedBy?.name}
                  </div>
                </div>
                <StatusBadge status={e.status} />
              </div>
              {can('fee:manage') && !(e.status === 'INVOICED' && onNote.has(e.invoiceReference)) ? (
                <StatusChanger matterId={matterId} entry={e} onDone={fees.reload} />
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
