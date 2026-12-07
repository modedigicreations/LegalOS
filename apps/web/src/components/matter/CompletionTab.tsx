'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Field, Loading, Notice, formatDate, useAction, useApiQuery } from '@/components/ui';
import type { TabProps } from './common';
import { ProgressBar, day, type CompletionStepView, type CompletionView } from '@/components/property/types';

const today = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);

function StepForm({ matterId, s, documents, onDone }: {
  matterId: string;
  s: CompletionStepView;
  documents: CompletionView['documents'];
  onDone: () => Promise<void>;
}) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [status, setStatus] = useState<'DONE' | 'NOT_NEEDED' | 'PENDING'>(s.status === 'PENDING' ? 'DONE' : s.status);
  const [doneOn, setDoneOn] = useState(s.doneOn ?? today());
  const [reference, setReference] = useState(s.reference ?? '');
  const [note, setNote] = useState(s.note ?? '');
  const [evidence, setEvidence] = useState(s.evidence?.versionId ?? '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ deadlinesStarted: Array<{ title: string; dueDate: string }> }>(
            `matters/${matterId}/completion/steps/${s.code}`,
            {
              body:
                status === 'PENDING'
                  ? { status }
                  : {
                      status,
                      doneOn: status === 'DONE' ? doneOn : undefined,
                      reference: reference || undefined,
                      note: note || undefined,
                      evidenceDocumentVersionId: evidence || undefined,
                    },
            },
          );
          await onDone();
          const started = r.deadlinesStarted.map((d) => `${d.title} by ${formatDate(day(d.dueDate))}`).join('; ');
          const what = status === 'DONE' ? 'recorded' : status === 'NOT_NEEDED' ? 'marked not needed' : 'reopened';
          return `${s.label} ${what}.${started ? ` Next: ${started}. Reminders are set.` : ''}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Status">
          <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            <option value="DONE">Done</option>
            <option value="NOT_NEEDED">Not needed on this matter</option>
            {s.status !== 'PENDING' ? <option value="PENDING">Not done yet (reopen)</option> : null}
          </select>
        </Field>
        {status === 'DONE' ? (
          <Field label="Date done">
            <input type="date" required max={today()} value={doneOn} onChange={(e) => setDoneOn(e.target.value)} />
          </Field>
        ) : null}
        {status !== 'PENDING' ? (
          <>
            <Field label="Reference (optional)" hint={s.hint || undefined} className="span-2">
              <input maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} />
            </Field>
            <Field label={status === 'NOT_NEEDED' ? 'Why it is not needed' : 'Note for the team (optional)'} className="span-2">
              <textarea
                rows={2}
                maxLength={1000}
                required={status === 'NOT_NEEDED'}
                minLength={status === 'NOT_NEEDED' ? 5 : undefined}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
            {documents.length || s.evidence ? (
              <Field label="Proof from Documents (optional)" className="span-2">
                <select value={evidence} onChange={(e) => setEvidence(e.target.value)}>
                  <option value="">None</option>
                  {s.evidence && !documents.some((d) => d.versionId === s.evidence!.versionId) ? (
                    <option value={s.evidence.versionId}>{s.evidence.title} (earlier version)</option>
                  ) : null}
                  {documents.map((d) => (
                    <option key={d.versionId} value={d.versionId}>
                      {d.title}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
          </>
        ) : null}
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Save
      </button>
    </form>
  );
}

function Settings({ matterId, data, onDone }: { matterId: string; data: CompletionView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [share, setShare] = useState(data.settings.shareWithClient);
  const [target, setTarget] = useState(data.settings.targetCompletionDate ?? '');
  const [roles, setRoles] = useState<string[]>(data.settings.visibleToPartyRoles);
  const toggle = (r: string, on: boolean) => setRoles((p) => (on ? [...new Set([...p, r])] : p.filter((x) => x !== r)));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/completion/settings`, {
            body: { shareWithClient: share, targetCompletionDate: target || null, visibleToPartyRoles: roles },
          });
          await onDone();
          return 'Saved.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Target completion date (optional)">
          <input type="date" value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
      </div>
      <Check
        label="Show progress to the client in their portal (dates only, never your notes or references)"
        checked={share}
        onChange={setShare}
      />
      {share ? (
        <fieldset className="field">
          <legend>Who sees it</legend>
          <Check label="Our client" checked={roles.includes('CLIENT')} onChange={(v) => toggle('CLIENT', v)} />
          <Check label="Buyer" checked={roles.includes('BUYER')} onChange={(v) => toggle('BUYER', v)} />
          <Check label="Seller (usually the other side on a purchase)" checked={roles.includes('SELLER')} onChange={(v) => toggle('SELLER', v)} />
        </fieldset>
      ) : null}
      <button className="btn btn-small btn-secondary" disabled={action.busy}>
        Save settings
      </button>
    </form>
  );
}

export function CompletionTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<CompletionView>(`matters/${matterId}/completion`);
  const canEdit = can('matter:update') && can('obligation:manage');
  const d = q.data;
  if (q.error) return <Notice tone="error">{q.error}</Notice>;
  if (!d) return <Loading />;
  const currentLabel = d.current ? d.steps.find((s) => s.code === d.current)!.label : null;
  return (
    <>
      <section className="card" aria-labelledby="completion-h" data-testid="completion-summary">
        <h2 id="completion-h">Completion</h2>
        {d.property ? <p className="meta">{d.property.address}</p> : null}
        <p>
          <strong>
            {d.progress.done} of {d.progress.applicable} steps done
          </strong>
          {currentLabel ? ` · next: ${currentLabel}` : ' · complete'}
          {d.settings.targetCompletionDate ? ` · target ${formatDate(day(d.settings.targetCompletionDate))}` : ''}
        </p>
        <ProgressBar done={d.progress.done} applicable={d.progress.applicable} label="Completion progress" />
        {canEdit ? (
          <Disclosure summary="Target date and client view">
            <Settings matterId={matterId} data={d} onDone={q.reload} />
          </Disclosure>
        ) : null}
      </section>

      <section className="card" aria-labelledby="steps-h">
        <h2 id="steps-h">Steps</h2>
        <p className="hint">
          Recording when the deed was executed starts the 30-day stamping window. Stamping and consent start the firm&apos;s own
          targets for consent and registration. Each deadline goes into Deadlines, with email reminders.
        </p>
        <ol className="steps" data-testid="completion-steps">
          {d.steps.map((s) => (
            <li key={s.code} className={`step step-${s.status.toLowerCase()}${s.code === d.current ? ' step-current' : ''}`}>
              <div className="money-row">
                <div className="main">
                  <div className="title">{s.label}</div>
                  <div className="meta">
                    {s.status === 'DONE' && s.doneOn ? `Done ${formatDate(day(s.doneOn))}` : null}
                    {s.status === 'NOT_NEEDED' ? 'Not needed' : null}
                    {s.status === 'PENDING' ? (s.code === d.current ? 'Next step' : 'Not done yet') : null}
                    {s.reference ? ` · ${s.reference}` : ''}
                    {s.evidence ? ` · proof: ${s.evidence.title}` : ''}
                  </div>
                  {s.note ? <div className="meta">{s.note}</div> : null}
                  {s.deadline ? (
                    <div className="meta">
                      <span className={`badge ${s.deadline.overdue ? 'badge-danger' : 'badge-warn'}`}>
                        {s.deadline.overdue ? 'Overdue' : 'Due'} {formatDate(day(s.deadline.dueDate))}
                      </span>{' '}
                      {s.deadline.basis}
                    </div>
                  ) : null}
                </div>
                <span className={`badge ${s.status === 'DONE' ? 'badge-ok' : ''}`}>
                  {s.status === 'DONE' ? 'Done' : s.status === 'NOT_NEEDED' ? 'N/A' : 'To do'}
                </span>
              </div>
              {canEdit ? (
                <Disclosure
                  key={`${s.code}-${s.status}-${s.doneOn}`}
                  summary={s.status === 'PENDING' ? `Record: ${s.label}` : `Change: ${s.label}`}
                >
                  <StepForm matterId={matterId} s={s} documents={d.documents} onDone={q.reload} />
                </Disclosure>
              ) : null}
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
