'use client';

import { useState } from 'react';
import { ObligationTypeSchema, ReminderChannelSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { ObligationItem, Row } from '@/lib/client/types';
import {
  ActionStatus,
  Disclosure,
  DueLabel,
  Empty,
  Field,
  MultiCheck,
  Notice,
  Options,
  StatusBadge,
  formatDate,
  humanize,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { StaffSelect, VersionSelect, dateInputToIso, type Dossier, type TabProps } from './common';

function AddObligation({ matterId, staff, onDone }: { matterId: string; staff: TabProps['staff']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [type, setType] = useState('FILING');
  const [due, setDue] = useState('');
  const [channels, setChannels] = useState<string[]>(['EMAIL']);
  const [offsets, setOffsets] = useState('30, 7, 1');
  const [owner, setOwner] = useState('');
  const [description, setDescription] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const offs = offsets
            .split(/[,\s]+/)
            .filter(Boolean)
            .map((s) => Number(s));
          if (offs.some((n) => !Number.isInteger(n) || n < 0)) throw new Error('Reminder days must be whole numbers.');
          const res = await api<{ remindersQueued?: number }>(`matters/${matterId}/obligations`, {
            body: {
              title,
              obligationType: type,
              dueDateIso: dateInputToIso(due),
              reminderChannels: channels,
              reminderOffsetsDays: offs,
              responsibleUserId: owner || undefined,
              description: description || undefined,
            },
          });
          setTitle('');
          setDue('');
          setDescription('');
          await onDone();
          return `Deadline added${res.remindersQueued !== undefined ? ` · ${res.remindersQueued} reminders scheduled` : ''}.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="What is due" className="span-2">
          <input required minLength={2} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="File Governor's consent application" />
        </Field>
        <Field label="Type">
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <Options values={ObligationTypeSchema.options} />
          </select>
        </Field>
        <Field label="Due date">
          <input type="date" required value={due} onChange={(e) => setDue(e.target.value)} />
        </Field>
        <StaffSelect staff={staff} value={owner} onChange={setOwner} label="Responsible" />
        <Field label="Remind this many days before" hint="comma separated">
          <input value={offsets} onChange={(e) => setOffsets(e.target.value)} />
        </Field>
        <Field label="Notes" className="span-2">
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
        </Field>
      </div>
      <MultiCheck legend="Remind by" options={ReminderChannelSchema.options} value={channels} onChange={setChannels} />
      <button className="btn" disabled={action.busy || channels.length === 0}>
        Add deadline
      </button>
    </form>
  );
}

function Reminders({ matterId, obligationId }: { matterId: string; obligationId: string }) {
  const { data, error, loading } = useApiQuery<{ reminders: Row[] }>(`matters/${matterId}/obligations/${obligationId}/reminders`);
  if (loading && !data) return <p className="meta">Loading reminders…</p>;
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!data?.reminders.length) return <Empty>No reminders scheduled.</Empty>;
  return (
    <ul className="list">
      {data.reminders.map((r) => (
        <li key={r.id}>
          <div className="main">
            <div>
              {r.channel} · {r.offset_days === null ? 'catch-up' : `${r.offset_days} days before`}
            </div>
            <div className="meta">
              {formatDate(r.scheduled_for, true)}
              {r.last_error ? ` · ${humanize(r.last_error)}` : ''}
            </div>
          </div>
          <StatusBadge status={r.status} />
        </li>
      ))}
    </ul>
  );
}

function CloseObligation({ matterId, o, dossier, onDone }: { matterId: string; o: ObligationItem; dossier: Dossier; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [evidence, setEvidence] = useState('');
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const action = useAction({ persist: true });
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            await api(`matters/${matterId}/obligations/${o.id}/fulfil`, {
              body: { evidenceDocumentVersionId: evidence || undefined, note: note || undefined },
            });
            await onDone();
            return 'Marked as done.';
          });
        }}
      >
        <VersionSelect dossier={dossier} value={evidence} onChange={setEvidence} label="Proof (optional)" />
        <Field label="Note">
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
        </Field>
        <button className="btn btn-small" disabled={action.busy}>
          Mark done
        </button>
      </form>
      <form
        style={{ marginBlockStart: '1rem' }}
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            await api(`matters/${matterId}/obligations/${o.id}/cancel`, { body: { reason } });
            await onDone();
            return 'Cancelled.';
          });
        }}
      >
        <Field label="Or cancel it — reason">
          <input required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <button className="btn btn-secondary btn-small" disabled={action.busy}>
          Cancel deadline
        </button>
      </form>
    </>
  );
}

export function DeadlinesTab({ matterId, dossier, staff, reload }: TabProps) {
  const can = useCan();
  const list = useApiQuery<{ obligations: ObligationItem[] }>(`matters/${matterId}/obligations`);
  const refresh = async () => {
    await Promise.all([list.reload(), reload()]);
  };
  const items = list.data?.obligations ?? [];
  return (
    <>
      {can('obligation:manage') ? (
        <Disclosure summary="Add a deadline">
          <AddObligation matterId={matterId} staff={staff} onDone={refresh} />
        </Disclosure>
      ) : null}
      <section className="card">
        <h2>Deadlines</h2>
        {list.error ? <Notice tone="error">{list.error}</Notice> : null}
        {list.data && items.length === 0 ? <Empty>No deadlines on this matter.</Empty> : null}
        <ul className="list">
          {items.map((o) => (
            <li key={o.id} style={{ display: 'block' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div className="main">
                  <div className="title">{o.title}</div>
                  <div className="meta">
                    {humanize(o.obligationType)} · {formatDate(o.dueDate)}
                    {o.responsibleName ? ` · ${o.responsibleName}` : ''} · {o.reminderChannels.join(', ')}
                    {o.fromAiExtraction ? ' · from a verified AI summary' : ''}
                  </div>
                </div>
                <DueLabel days={o.daysRemaining} status={o.status} />
              </div>
              <Disclosure summary="Reminders">
                <Reminders matterId={matterId} obligationId={o.id} />
              </Disclosure>
              {(o.status === 'ACTIVE' || o.status === 'OVERDUE') && can('obligation:manage') ? (
                <Disclosure summary="Close">
                  <CloseObligation matterId={matterId} o={o} dossier={dossier} onDone={refresh} />
                </Disclosure>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
