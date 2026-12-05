'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CrossModuleLinkTypeSchema } from '@legalos/contracts';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, StatusBadge, formatDate, humanize, useAction } from '@/components/ui';
import { StaffSelect, dateInputToIso, type TabProps } from './common';

const FLOW_TARGET: Record<string, { from: string; to: string; label: string }> = {
  PROPERTY_TO_CONTRACTS: { from: 'PROPERTY', to: 'CONTRACTS', label: 'Property → Contracts (e.g. a lease or facility agreement)' },
  CONTRACTS_TO_LITIGATION: { from: 'CONTRACTS', to: 'LITIGATION', label: 'Contracts → Litigation (a dispute)' },
  CONTRACTS_COMPLIANCE_SYNC: { from: 'CONTRACTS', to: 'COMPLIANCE', label: 'Contracts → Compliance' },
  COMPLIANCE_TO_PROPERTY: { from: 'COMPLIANCE', to: 'PROPERTY', label: 'Compliance → Property' },
};

function AddTask({ matterId, staff, reload }: TabProps) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [approval, setApproval] = useState(false);
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/tasks`, {
            body: { title, assigneeUserId: assignee || undefined, dueDateIso: dateInputToIso(due), requiresPartnerApproval: approval },
          });
          setTitle('');
          setDue('');
          await reload();
          return 'Task added.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Task">
        <input required minLength={2} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <div className="form-grid">
        <StaffSelect staff={staff} value={assignee} onChange={setAssignee} label="Assign to" emptyLabel="Unassigned" />
        <Field label="Due">
          <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </Field>
      </div>
      <Check label="Needs partner sign-off" checked={approval} onChange={setApproval} />
      <button className="btn btn-secondary" disabled={action.busy}>
        Add task
      </button>
    </form>
  );
}

function Handoff({ matterId, dossier }: TabProps) {
  const { api } = useSession();
  const router = useRouter();
  const flows = CrossModuleLinkTypeSchema.options.filter((f) => FLOW_TARGET[f]?.from === dossier.matter.module);
  const [linkType, setLinkType] = useState<string>(flows[0] ?? '');
  const [title, setTitle] = useState('');
  const [ref, setRef] = useState('');
  const [docs, setDocs] = useState<string[]>([]);
  const action = useAction();
  if (!flows.length) return <Empty>No hand-offs are available from a {humanize(dossier.matter.module)} matter.</Empty>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const res = await api<{ targetMatterId?: string; newMatterId?: string }>(`matters/${matterId}/cross-module-handoff`, {
            body: {
              targetModule: FLOW_TARGET[linkType]!.to,
              linkType,
              newMatterTitle: title,
              newMatterReferenceCode: ref,
              carryOverDocumentIds: docs,
            },
          });
          const id = res.targetMatterId ?? res.newMatterId;
          if (id) router.push(`/workspace/matters/${id}`);
          return 'New matter opened.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Hand off to">
        <select value={linkType} onChange={(e) => setLinkType(e.target.value)}>
          {flows.map((f) => (
            <option key={f} value={f}>
              {FLOW_TARGET[f]!.label}
            </option>
          ))}
        </select>
      </Field>
      <div className="form-grid">
        <Field label="New matter title">
          <input required minLength={3} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="New reference">
          <input required minLength={3} value={ref} onChange={(e) => setRef(e.target.value)} />
        </Field>
      </div>
      {dossier.documents.length ? (
        <fieldset>
          <legend>Carry over documents</legend>
          {dossier.documents.map((d) => (
            <Check
              key={d.id}
              label={d.title}
              checked={docs.includes(d.id)}
              onChange={(on) => setDocs((s) => (on ? [...s, d.id] : s.filter((x) => x !== d.id)))}
            />
          ))}
        </fieldset>
      ) : null}
      <button className="btn" disabled={action.busy}>
        Open linked matter
      </button>
    </form>
  );
}

export function ActivityTab(props: TabProps) {
  const { dossier, staff, matterId } = props;
  const can = useCan();
  const nameOf = (id: string | null) => staff.find((s) => s.id === id)?.full_name;
  return (
    <>
      <section className="card">
        <h2>Tasks</h2>
        {dossier.tasks.length === 0 ? <Empty>No tasks.</Empty> : null}
        <ul className="list">
          {dossier.tasks.map((t) => (
            <li key={t.id}>
              <div className="main">
                <div className="title">{t.title}</div>
                <div className="meta">
                  {nameOf(t.assignee_user_id) ?? 'Unassigned'}
                  {t.due_date ? ` · due ${formatDate(t.due_date)}` : ''}
                  {t.requires_partner_approval ? ' · needs partner sign-off' : ''}
                </div>
              </div>
              <StatusBadge status={t.status} />
            </li>
          ))}
        </ul>
        {can('task:manage') ? (
          <Disclosure summary="Add a task">
            <AddTask {...props} />
          </Disclosure>
        ) : null}
      </section>

      <section className="card">
        <h2>Linked matters</h2>
        {dossier.crossModuleLinks.length === 0 ? <Empty>None.</Empty> : null}
        <ul className="list">
          {dossier.crossModuleLinks.map((l) => {
            const otherId = l.source_matter_id === matterId ? l.target_matter_id : l.source_matter_id;
            return (
              <li key={l.id}>
                <Link className="main row-link" href={`/workspace/matters/${otherId}`}>
                  <div className="title">{l.source_matter_id === matterId ? l.target_title : 'Source matter'}</div>
                  <div className="meta">
                    {humanize(l.link_type)}
                    {l.source_matter_id === matterId ? ` · ${l.target_ref}` : ''}
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
        {can('matter:create') ? (
          <Disclosure summary="Hand off to another practice area">
            <Handoff {...props} />
          </Disclosure>
        ) : null}
      </section>

      <section className="card">
        <h2>Timeline</h2>
        {dossier.timeline.length === 0 ? <Empty>No activity yet.</Empty> : null}
        <ul className="list">
          {dossier.timeline.map((t) => (
            <li key={t.id}>
              <div className="main">
                <div>{t.summary}</div>
                <div className="meta">
                  {formatDate(t.occurred_at, true)} · {t.actor_label} · {humanize(t.event_type)}
                  {t.visibility_scope !== 'INTERNAL_ONLY' ? ' · visible on portal' : ''}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
