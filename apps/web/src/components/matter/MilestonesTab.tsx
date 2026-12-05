'use client';

import { useState } from 'react';
import { CurrencyCodeSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Options,
  StatusBadge,
  formatDate,
  formatMoney,
  toMinor,
  useAction,
} from '@/components/ui';
import { VersionSelect, VisibilityFields, dateInputToIso, type Dossier, type TabProps } from './common';

function VerifyMilestone({ matterId, m, dossier, reload }: { matterId: string; m: Row; dossier: Dossier; reload: () => Promise<void> }) {
  const { api } = useSession();
  const [evidence, setEvidence] = useState('');
  const [notes, setNotes] = useState('');
  const action = useAction({ persist: true });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/milestones/${m.id}/verify`, {
            body: { evidenceDocumentVersionId: evidence, verificationNotes: notes },
          });
          await reload();
          return 'Milestone verified.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <VersionSelect dossier={dossier} value={evidence} onChange={setEvidence} label="Evidence" required />
      <Field label="Notes">
        <input required minLength={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <button className="btn btn-small" disabled={action.busy}>
        Verify milestone
      </button>
    </form>
  );
}

function VerifyPayment({ matterId, st, dossier, reload }: { matterId: string; st: Row; dossier: Dossier; reload: () => Promise<void> }) {
  const { api } = useSession();
  const [receipt, setReceipt] = useState<string>(st.receipt_document_version_id ?? '');
  const action = useAction({ persist: true });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/payment-stages/${st.id}/verify`, { body: { receiptDocumentVersionId: receipt } });
          await reload();
          return 'Payment verified.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <VersionSelect dossier={dossier} value={receipt} onChange={setReceipt} label="Payment receipt" required />
      <button className="btn btn-small" disabled={action.busy}>
        Verify payment
      </button>
    </form>
  );
}

function AddMilestone({ matterId, dossier, reload }: TabProps) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [scope, setScope] = useState('ALL_PORTAL_PARTIES');
  const [roles, setRoles] = useState<string[]>(['CLIENT', 'BUYER', 'SELLER']);
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const next = Math.max(0, ...dossier.milestones.map((m) => Number(m.sequence_order))) + 1;
          await api(`matters/${matterId}/milestones`, {
            body: {
              title,
              sequenceOrder: next,
              dueDateIso: dateInputToIso(due),
              visibilityScope: scope,
              visibleToPartyRoles: roles,
            },
          });
          setTitle('');
          setDue('');
          await reload();
          return 'Milestone added.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Title">
        <input required minLength={2} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Target date">
        <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
      </Field>
      <VisibilityFields scope={scope} roles={roles} onScope={setScope} onRoles={setRoles} />
      <button className="btn" disabled={action.busy}>
        Add milestone
      </button>
    </form>
  );
}

function AddPaymentStage({ matterId, dossier, reload }: TabProps) {
  const { api } = useSession();
  const [f, setF] = useState({ stageName: '', amount: '', beneficiaryLabel: '', instructions: '', currency: dossier.matter.currency });
  const [prereqs, setPrereqs] = useState<string[]>([]);
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!prereqs.length) throw new Error('Pick at least one milestone that must be verified first.');
          const next = Math.max(0, ...dossier.paymentStages.map((s) => Number(s.sequence_order))) + 1;
          await api(`matters/${matterId}/payment-stages`, {
            body: {
              stageName: f.stageName,
              sequenceOrder: next,
              amountMinor: toMinor(f.amount),
              currency: f.currency,
              beneficiaryLabel: f.beneficiaryLabel,
              escrowOrAccountInstructions: f.instructions || undefined,
              prerequisiteMilestoneIds: prereqs,
            },
          });
          setF((s) => ({ ...s, stageName: '', amount: '', instructions: '' }));
          setPrereqs([]);
          await reload();
          return 'Payment stage added.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Stage">
          <input required minLength={2} value={f.stageName} onChange={set('stageName')} placeholder="Balance of purchase price" />
        </Field>
        <Field label="Amount">
          <input required inputMode="decimal" value={f.amount} onChange={set('amount')} />
        </Field>
        <Field label="Currency">
          <select value={f.currency} onChange={set('currency')}>
            <Options values={CurrencyCodeSchema.options} labels={{ NGN: 'NGN', USD: 'USD', GBP: 'GBP', EUR: 'EUR' }} />
          </select>
        </Field>
        <Field label="Paid to">
          <input required minLength={2} value={f.beneficiaryLabel} onChange={set('beneficiaryLabel')} placeholder="Vendor's solicitors (escrow)" />
        </Field>
        <Field label="Account / escrow instructions" hint="stored encrypted" className="span-2">
          <textarea value={f.instructions} onChange={set('instructions')} maxLength={500} />
        </Field>
      </div>
      <fieldset>
        <legend>Unlocks once these milestones are verified</legend>
        {dossier.milestones.length === 0 ? <Empty>Add a milestone first.</Empty> : null}
        {dossier.milestones.map((m) => (
          <Check
            key={m.id}
            label={`${m.sequence_order}. ${m.title}`}
            checked={prereqs.includes(m.id)}
            onChange={(on) => setPrereqs((p) => (on ? [...p, m.id] : p.filter((x) => x !== m.id)))}
          />
        ))}
      </fieldset>
      <button className="btn" disabled={action.busy}>
        Add payment stage
      </button>
    </form>
  );
}

export function MilestonesTab(props: TabProps) {
  const { matterId, dossier, reload } = props;
  const can = useCan();
  const titleOf = (id: string) => dossier.milestones.find((m) => m.id === id)?.title ?? 'milestone';
  return (
    <>
      <section className="card" aria-labelledby="ms-head">
        <h2 id="ms-head">Milestones</h2>
        {dossier.milestones.length === 0 ? <Empty>No milestones yet.</Empty> : null}
        <ul className="list">
          {dossier.milestones.map((m) => (
            <li key={m.id} style={{ display: 'block' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div className="main">
                  <div className="title">
                    {m.sequence_order}. {m.title}
                  </div>
                  <div className="meta">
                    {m.due_date ? `Target ${formatDate(m.due_date)}` : 'No target date'}
                    {m.verified_at ? ` · verified ${formatDate(m.verified_at)}` : ''}
                    {m.verification_notes ? ` · ${m.verification_notes}` : ''}
                  </div>
                </div>
                <StatusBadge status={m.status} />
              </div>
              {m.status !== 'VERIFIED' && can('milestone:verify') ? (
                <Disclosure summary="Verify with evidence">
                  <VerifyMilestone matterId={matterId} m={m} dossier={dossier} reload={reload} />
                </Disclosure>
              ) : null}
            </li>
          ))}
        </ul>
        {can('matter:update') ? (
          <Disclosure summary="Add a milestone">
            <AddMilestone {...props} />
          </Disclosure>
        ) : null}
      </section>

      <section className="card" aria-labelledby="pay-head">
        <h2 id="pay-head">Payment stages</h2>
        <p className="hint">A payment stage unlocks only when every milestone before it has been verified with evidence.</p>
        {dossier.paymentStages.length === 0 ? <Empty>No payment stages yet.</Empty> : null}
        <ul className="list">
          {dossier.paymentStages.map((st) => {
            const status = st.gate?.effectiveStatus ?? st.status;
            const blocking: string[] = st.gate?.blockingMilestoneIds ?? [];
            return (
              <li key={st.id} style={{ display: 'block' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <div className="main">
                    <div className="title">
                      {st.sequence_order}. {st.stage_name} — {formatMoney(st.amount_minor, st.currency)}
                    </div>
                    <div className="meta">To {st.beneficiary_label}</div>
                    {st.escrowInstructions ? <div className="meta">{st.escrowInstructions}</div> : null}
                    {blocking.length ? (
                      <div className="meta">Waiting on: {blocking.map(titleOf).join(', ')}</div>
                    ) : null}
                  </div>
                  <StatusBadge status={status} />
                </div>
                {status !== 'LAWYER_VERIFIED' && status !== 'LOCKED_PENDING_MILESTONES' && can('payment_stage:verify') ? (
                  <Disclosure summary="Verify payment received">
                    <VerifyPayment matterId={matterId} st={st} dossier={dossier} reload={reload} />
                  </Disclosure>
                ) : null}
              </li>
            );
          })}
        </ul>
        {can('payment_stage:manage') ? (
          <Disclosure summary="Add a payment stage">
            <AddPaymentStage {...props} />
          </Disclosure>
        ) : null}
      </section>
    </>
  );
}
