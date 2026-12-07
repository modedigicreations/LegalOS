'use client';

import { useState } from 'react';
import {
  CAC_ENTITY_TYPES,
  CAC_ENTITY_TYPE_LABELS,
  CAC_FILING_LABELS,
  CAC_FILING_TYPES,
  CAC_PERSON_ROLE_LABELS,
  CAC_ROLES_FOR,
  isCompany,
  type CacEntityType,
  type CacPersonRole,
} from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, useAction, useApiQuery } from '@/components/ui';
import type { TabProps } from './common';
import { day, lagosToday, type CacFiling, type CacMatterView, type CacPerson } from '@/components/cac/types';

type Entity = CacMatterView['entities'][number];
type Scheduled = { scheduled?: Array<{ title: string; dueDate: string }>; filing?: { title: string; dueDate: string } | null };

const nextText = (r: Scheduled) => {
  const list = [...(r.scheduled ?? []), ...(r.filing ? [r.filing] : [])];
  return list.length ? ` Due: ${list.map((s) => `${s.title} by ${formatDate(day(s.dueDate))}`).join('; ')}. Reminders are set.` : '';
};

function AddEntity({ matterId, onDone }: { matterId: string; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [type, setType] = useState<CacEntityType>('PRIVATE_COMPANY');
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [registeredOn, setRegisteredOn] = useState('');
  const [address, setAddress] = useState('');
  const [lastAr, setLastAr] = useState('');
  const [lastAgm, setLastAgm] = useState('');
  const [agmExempt, setAgmExempt] = useState(false);
  const [share, setShare] = useState(true);
  const company = isCompany(type);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<Scheduled>(`matters/${matterId}/cac/entities`, {
            body: {
              entityType: type,
              name,
              registrationNumber: number,
              registeredOn,
              registeredAddress: address,
              lastAnnualReturnYear: lastAr ? Number(lastAr) : undefined,
              lastAgmOn: company && !agmExempt && lastAgm ? lastAgm : undefined,
              agmExempt: company ? agmExempt : true,
              shareWithClient: share,
            },
          });
          await onDone();
          setName('');
          setNumber('');
          return `${name} added.${nextText(r)}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Type">
          <select value={type} onChange={(e) => setType(e.target.value as CacEntityType)}>
            {CAC_ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {CAC_ENTITY_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Registered name">
          <input required minLength={2} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="CAC number" hint="Like RC 1234567, BN 3456789 or IT 123456">
          <input required maxLength={14} value={number} onChange={(e) => setNumber(e.target.value)} />
        </Field>
        <Field label="Date of registration">
          <input type="date" required max={lagosToday()} value={registeredOn} onChange={(e) => setRegisteredOn(e.target.value)} />
        </Field>
        <Field label="Registered address" className="span-2">
          <input required minLength={5} maxLength={300} value={address} onChange={(e) => setAddress(e.target.value)} />
        </Field>
        <Field label="Last annual return filed for (year, optional)" hint="Leave blank to start from this year's return">
          <input type="number" min={1960} max={Number(lagosToday().slice(0, 4))} value={lastAr} onChange={(e) => setLastAr(e.target.value)} />
        </Field>
        {company && !agmExempt ? (
          <Field label="Date of last AGM (optional)" hint="Leave blank if none has been held yet">
            <input type="date" max={lagosToday()} value={lastAgm} onChange={(e) => setLastAgm(e.target.value)} />
          </Field>
        ) : null}
      </div>
      {company ? (
        <Check label="Exempt from holding an AGM (e.g. a small company or one with a single shareholder)" checked={agmExempt} onChange={setAgmExempt} />
      ) : null}
      <Check label="Show filing dates to our client in their portal (never notes or CAC references)" checked={share} onChange={setShare} />
      <button className="btn" disabled={action.busy}>
        Add
      </button>
    </form>
  );
}

function AddPerson({ matterId, e, onDone }: { matterId: string; e: Entity; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const roles = CAC_ROLES_FOR[e.entityType];
  const [role, setRole] = useState<CacPersonRole>(roles[0]!);
  const [fullName, setFullName] = useState('');
  const [nationality, setNationality] = useState('');
  const [address, setAddress] = useState('');
  const [appointedOn, setAppointedOn] = useState(lagosToday());
  const [shares, setShares] = useState('');
  const [control, setControl] = useState('');
  const [percent, setPercent] = useState('');
  const [notify, setNotify] = useState(true);
  const atRegistration = appointedOn === e.registeredOn;
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void action.run(async () => {
          const r = await api<Scheduled>(`matters/${matterId}/cac/entities/${e.id}/people`, {
            body: {
              role,
              fullName,
              nationality: nationality || undefined,
              address: address || undefined,
              appointedOn,
              sharesHeld: role === 'SHAREHOLDER' ? Number(shares) : undefined,
              controlNature: role === 'PSC' ? control : undefined,
              controlPercent: role === 'PSC' && percent ? Number(percent) : undefined,
              notifyCac: notify,
            },
          });
          await onDone();
          setFullName('');
          return `${fullName} added to the register.${nextText(r)}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Role">
          <select value={role} onChange={(ev) => setRole(ev.target.value as CacPersonRole)}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {CAC_PERSON_ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Full name (or company name)">
          <input required minLength={2} maxLength={200} value={fullName} onChange={(ev) => setFullName(ev.target.value)} />
        </Field>
        <Field label="Date appointed or became a member" hint="The date of registration means they were filed with the incorporation">
          <input type="date" required min={e.registeredOn} max={lagosToday()} value={appointedOn} onChange={(ev) => setAppointedOn(ev.target.value)} />
        </Field>
        <Field label="Nationality (optional)">
          <input maxLength={80} value={nationality} onChange={(ev) => setNationality(ev.target.value)} />
        </Field>
        <Field label="Address (optional)" className="span-2">
          <input maxLength={300} value={address} onChange={(ev) => setAddress(ev.target.value)} />
        </Field>
        {role === 'SHAREHOLDER' ? (
          <Field label="Number of shares">
            <input type="number" required min={1} step={1} value={shares} onChange={(ev) => setShares(ev.target.value)} />
          </Field>
        ) : null}
        {role === 'PSC' ? (
          <>
            <Field label="Nature of control" hint="e.g. holds 30% of the shares, or can appoint most directors" className="span-2">
              <input required maxLength={300} value={control} onChange={(ev) => setControl(ev.target.value)} />
            </Field>
            <Field label="Percentage (optional)">
              <input type="number" min={0} max={100} step="0.01" value={percent} onChange={(ev) => setPercent(ev.target.value)} />
            </Field>
          </>
        ) : null}
      </div>
      {!atRegistration ? <Check label="This change must be filed with CAC: add the filing and its deadline" checked={notify} onChange={setNotify} /> : null}
      <button className="btn btn-small" disabled={action.busy}>
        Add to register
      </button>
    </form>
  );
}

function CeasePerson({ matterId, e, p, onDone }: { matterId: string; e: Entity; p: CacPerson; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [ceasedOn, setCeasedOn] = useState(lagosToday());
  const [reason, setReason] = useState('');
  const [notify, setNotify] = useState(true);
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void action.run(async () => {
          const r = await api<Scheduled>(`matters/${matterId}/cac/entities/${e.id}/people/${p.id}/cease`, {
            body: { ceasedOn, reason, notifyCac: notify },
          });
          await onDone();
          return `${p.fullName} recorded as left.${nextText(r)}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Date they left">
          <input type="date" required min={p.appointedOn} max={lagosToday()} value={ceasedOn} onChange={(ev) => setCeasedOn(ev.target.value)} />
        </Field>
        <Field label="Reason" hint="e.g. resigned, removed at EGM, transferred all shares">
          <input required minLength={3} maxLength={300} value={reason} onChange={(ev) => setReason(ev.target.value)} />
        </Field>
      </div>
      <Check label="File this change with CAC: add the filing and its deadline" checked={notify} onChange={setNotify} />
      <button className="btn btn-small btn-secondary" disabled={action.busy}>
        Record that they left
      </button>
    </form>
  );
}

function FilingForm({ matterId, f, documents, onDone }: { matterId: string; f: CacFiling; documents: CacMatterView['documents']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [status, setStatus] = useState<'DUE' | 'FILED' | 'NOT_NEEDED'>(f.status === 'DUE' ? 'FILED' : f.status);
  const [filedOn, setFiledOn] = useState(f.filedOn ?? lagosToday());
  const [reference, setReference] = useState(f.cacReference ?? '');
  const [note, setNote] = useState('');
  const [evidence, setEvidence] = useState(f.evidence?.versionId ?? '');
  const [dueDate, setDueDate] = useState(f.dueDate);
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void action.run(async () => {
          const r = await api<Scheduled>(`matters/${matterId}/cac/filings/${f.id}`, {
            method: 'PATCH',
            body:
              status === 'DUE'
                ? { status, dueDate, note: note || undefined }
                : {
                    status,
                    filedOn: status === 'FILED' ? filedOn : undefined,
                    cacReference: status === 'FILED' ? reference || undefined : undefined,
                    evidenceDocumentVersionId: status === 'FILED' ? evidence || undefined : undefined,
                    note: note || undefined,
                  },
          });
          await onDone();
          const what = status === 'FILED' ? 'recorded as filed' : status === 'NOT_NEEDED' ? 'marked not needed' : f.status === 'DUE' ? 'due date changed' : 'reopened';
          return `${f.title} ${what}.${nextText(r)}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Status">
          <select value={status} onChange={(ev) => setStatus(ev.target.value as typeof status)}>
            <option value="FILED">Filed with CAC</option>
            <option value="NOT_NEEDED">Not needed</option>
            <option value="DUE">{f.status === 'DUE' ? 'Still due (change the date)' : 'Not filed yet (reopen)'}</option>
          </select>
        </Field>
        {status === 'FILED' ? (
          <>
            <Field label="Date filed">
              <input type="date" required max={lagosToday()} value={filedOn} onChange={(ev) => setFiledOn(ev.target.value)} />
            </Field>
            <Field label="CAC reference (optional)">
              <input maxLength={120} value={reference} onChange={(ev) => setReference(ev.target.value)} />
            </Field>
            {documents.length || f.evidence ? (
              <Field label="Proof from Documents (optional)">
                <select value={evidence} onChange={(ev) => setEvidence(ev.target.value)}>
                  <option value="">None</option>
                  {f.evidence && !documents.some((d) => d.versionId === f.evidence!.versionId) ? (
                    <option value={f.evidence.versionId}>{f.evidence.title} (earlier version)</option>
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
        {status === 'DUE' ? (
          <Field label="Due date">
            <input type="date" required value={dueDate} onChange={(ev) => setDueDate(ev.target.value)} />
          </Field>
        ) : null}
        <Field label={status === 'NOT_NEEDED' ? 'Why it is not needed' : 'Note for the team (optional)'} className="span-2">
          <textarea
            rows={2}
            maxLength={500}
            required={status === 'NOT_NEEDED'}
            minLength={status === 'NOT_NEEDED' ? 5 : undefined}
            value={note}
            onChange={(ev) => setNote(ev.target.value)}
          />
        </Field>
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Save
      </button>
    </form>
  );
}

function AddFiling({ matterId, e, onDone }: { matterId: string; e: Entity; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const types = CAC_FILING_TYPES.filter((t) => t !== 'ANNUAL_RETURN' && t !== 'AGM');
  const [type, setType] = useState<(typeof types)[number]>('OTHER');
  const [title, setTitle] = useState('');
  const [dueDate, setDueDate] = useState('');
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/cac/entities/${e.id}/filings`, { body: { filingType: type, title: title || undefined, dueDate } });
          await onDone();
          setTitle('');
          return 'Filing added, with reminders.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Filing">
          <select value={type} onChange={(ev) => setType(ev.target.value as typeof type)}>
            {types.map((t) => (
              <option key={t} value={t}>
                {CAC_FILING_LABELS[t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Description (optional)">
          <input maxLength={200} value={title} onChange={(ev) => setTitle(ev.target.value)} placeholder="e.g. Increase of share capital" />
        </Field>
        <Field label="Due date">
          <input type="date" required value={dueDate} onChange={(ev) => setDueDate(ev.target.value)} />
        </Field>
      </div>
      <button className="btn btn-small btn-secondary" disabled={action.busy}>
        Add filing
      </button>
    </form>
  );
}

function EntitySettings({ matterId, e, onDone }: { matterId: string; e: Entity; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [address, setAddress] = useState(e.registeredAddress);
  const [changedOn, setChangedOn] = useState(lagosToday());
  const [agmExempt, setAgmExempt] = useState(e.agmExempt);
  const [share, setShare] = useState(e.shareWithClient);
  const [status, setStatus] = useState(e.status);
  const moved = address.trim() !== e.registeredAddress;
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void action.run(async () => {
          const r = await api<Scheduled>(`matters/${matterId}/cac/entities/${e.id}`, {
            method: 'PATCH',
            body: {
              registeredAddress: moved ? address : undefined,
              addressChangedOn: moved ? changedOn : undefined,
              agmExempt: isCompany(e.entityType) && agmExempt !== e.agmExempt ? agmExempt : undefined,
              shareWithClient: share,
              status: status !== e.status ? status : undefined,
            },
          });
          await onDone();
          return `Saved.${nextText(r)}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Registered address" className="span-2">
          <input required minLength={5} maxLength={300} value={address} onChange={(ev) => setAddress(ev.target.value)} />
        </Field>
        {moved ? (
          <Field label="Date the address changed" hint="CAC must be told within 14 days">
            <input type="date" required max={lagosToday()} value={changedOn} onChange={(ev) => setChangedOn(ev.target.value)} />
          </Field>
        ) : null}
        <Field label="Status">
          <select value={status} onChange={(ev) => setStatus(ev.target.value as typeof status)}>
            <option value="ACTIVE">Active</option>
            <option value="STRUCK_OFF">Struck off</option>
            <option value="WOUND_UP">Wound up</option>
          </select>
        </Field>
      </div>
      {isCompany(e.entityType) ? <Check label="Exempt from holding an AGM" checked={agmExempt} onChange={setAgmExempt} /> : null}
      <Check label="Show filing dates to our client in their portal" checked={share} onChange={setShare} />
      {status !== 'ACTIVE' && e.status === 'ACTIVE' ? <Notice tone="warn">Every filing still due will be marked not needed.</Notice> : null}
      <button className="btn btn-small btn-secondary" disabled={action.busy}>
        Save
      </button>
    </form>
  );
}

function Register({ matterId, e, canEdit, onDone }: { matterId: string; e: Entity; canEdit: boolean; onDone: () => Promise<void> }) {
  const [showFormer, setShowFormer] = useState(false);
  const people = e.people.filter((p) => showFormer || !p.ceasedOn);
  const former = e.people.filter((p) => p.ceasedOn).length;
  const groups = CAC_ROLES_FOR[e.entityType].map((r) => ({ role: r, people: people.filter((p) => p.role === r) }));
  return (
    <div data-testid="cac-register">
      <h3>Registers</h3>
      {former ? <Check label={`Show people who have left (${former})`} checked={showFormer} onChange={setShowFormer} /> : null}
      {groups.map((g) => (
        <div key={g.role}>
          <h4>
            {CAC_PERSON_ROLE_LABELS[g.role]}s
            {g.role === 'SHAREHOLDER' && e.sharesIssued ? ` · ${e.sharesIssued.toLocaleString('en-NG')} shares held` : ''}
          </h4>
          {g.people.length === 0 ? <p className="meta">None recorded.</p> : null}
          <ul className="list">
            {g.people.map((p) => (
              <li key={p.id} style={{ display: 'block' }}>
                <div className="money-row">
                  <div className="main">
                    <div className="title">{p.fullName}</div>
                    <div className="meta">
                      From {formatDate(day(p.appointedOn))}
                      {p.ceasedOn ? ` to ${formatDate(day(p.ceasedOn))} (${p.ceaseReason})` : ''}
                      {p.sharesHeld ? ` · ${p.sharesHeld.toLocaleString('en-NG')} ${p.shareClass ?? ''} shares` : ''}
                      {p.controlNature ? ` · ${p.controlNature}` : ''}
                      {p.nationality ? ` · ${p.nationality}` : ''}
                    </div>
                  </div>
                  {p.ceasedOn ? <span className="badge">Left</span> : null}
                </div>
                {canEdit && !p.ceasedOn && e.status === 'ACTIVE' ? (
                  <Disclosure summary={`Record that ${p.fullName} left`}>
                    <CeasePerson matterId={matterId} e={e} p={p} onDone={onDone} />
                  </Disclosure>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {canEdit && e.status === 'ACTIVE' ? (
        <Disclosure summary="Add to a register">
          <AddPerson matterId={matterId} e={e} onDone={onDone} />
        </Disclosure>
      ) : null}
    </div>
  );
}

function Filings({ matterId, e, documents, canEdit, onDone }: { matterId: string; e: Entity; documents: CacMatterView['documents']; canEdit: boolean; onDone: () => Promise<void> }) {
  const [showDone, setShowDone] = useState(false);
  const due = e.filings.filter((f) => f.status === 'DUE');
  const done = e.filings.filter((f) => f.status !== 'DUE').reverse();
  const list = showDone ? [...due, ...done] : due;
  return (
    <div data-testid="cac-filings">
      <h3>Filings</h3>
      {done.length ? <Check label={`Show filed and not needed (${done.length})`} checked={showDone} onChange={setShowDone} /> : null}
      {list.length === 0 ? <Empty>Nothing due.</Empty> : null}
      <ul className="list">
        {list.map((f) => (
          <li key={f.id} style={{ display: 'block' }}>
            <div className="money-row">
              <div className="main">
                <div className="title">{f.title}</div>
                <div className="meta">
                  {f.status === 'DUE' ? `Due ${formatDate(day(f.dueDate))}` : null}
                  {f.status === 'FILED' && f.filedOn ? `Filed ${formatDate(day(f.filedOn))}` : null}
                  {f.status === 'NOT_NEEDED' ? 'Not needed' : null}
                  {f.cacReference ? ` · ${f.cacReference}` : ''}
                  {f.evidence ? ` · proof: ${f.evidence.title}` : ''}
                </div>
                {f.status === 'DUE' && f.basis ? <div className="meta">{f.basis}</div> : null}
                {f.note ? <div className="meta">{f.note}</div> : null}
              </div>
              <span className={`badge ${f.status === 'FILED' ? 'badge-ok' : f.overdue ? 'badge-danger' : f.status === 'DUE' ? 'badge-warn' : ''}`}>
                {f.status === 'FILED' ? 'Filed' : f.status === 'NOT_NEEDED' ? 'N/A' : f.overdue ? 'Overdue' : 'Due'}
              </span>
            </div>
            {canEdit ? (
              <Disclosure key={`${f.id}-${f.status}-${f.dueDate}`} summary={f.status === 'DUE' ? `Update: ${f.title}` : `Change: ${f.title}`}>
                <FilingForm matterId={matterId} f={f} documents={documents} onDone={onDone} />
              </Disclosure>
            ) : null}
          </li>
        ))}
      </ul>
      {canEdit && e.status === 'ACTIVE' ? (
        <Disclosure summary="Add another filing">
          <AddFiling matterId={matterId} e={e} onDone={onDone} />
        </Disclosure>
      ) : null}
    </div>
  );
}

export function CacTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<CacMatterView>(`matters/${matterId}/cac`);
  const canEdit = can('matter:update') && can('obligation:manage');
  const d = q.data;
  if (q.error) return <Notice tone="error">{q.error}</Notice>;
  if (!d) return <Loading />;
  return (
    <>
      {d.entities.length === 0 ? (
        <section className="card">
          <h2>Company secretarial</h2>
          <Empty>No company, business name or incorporated trustees on this matter yet.</Empty>
        </section>
      ) : null}
      {d.entities.map((e) => {
        const overdue = e.filings.filter((f) => f.overdue).length;
        return (
          <section key={e.id} className="card" aria-labelledby={`cac-${e.id}`} data-testid="cac-entity">
            <h2 id={`cac-${e.id}`}>{e.name}</h2>
            <p className="meta">
              {e.registrationNumber} · {CAC_ENTITY_TYPE_LABELS[e.entityType]} · registered {formatDate(day(e.registeredOn))}
            </p>
            <p className="meta">{e.registeredAddress}</p>
            <p>
              {e.status !== 'ACTIVE' ? <span className="badge">{e.status === 'STRUCK_OFF' ? 'Struck off' : 'Wound up'}</span> : null}
              {overdue ? <span className="badge badge-danger">{overdue} overdue</span> : null}
              {e.agmExempt && isCompany(e.entityType) ? <span className="badge">No AGM needed</span> : null}
            </p>
            <Filings matterId={matterId} e={e} documents={d.documents} canEdit={canEdit} onDone={q.reload} />
            <Register matterId={matterId} e={e} canEdit={canEdit} onDone={q.reload} />
            {canEdit ? (
              <Disclosure summary="Address, AGM and status">
                <EntitySettings key={`${e.registeredAddress}-${e.agmExempt}-${e.status}-${e.shareWithClient}`} matterId={matterId} e={e} onDone={q.reload} />
              </Disclosure>
            ) : null}
          </section>
        );
      })}
      {canEdit ? (
        <section className="card">
          <Disclosure summary="Add a company, business name or incorporated trustees">
            <AddEntity matterId={matterId} onDone={q.reload} />
          </Disclosure>
        </section>
      ) : null}
    </>
  );
}
