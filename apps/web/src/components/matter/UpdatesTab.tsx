'use client';

import { useState } from 'react';
import { UPDATE_MAX_LENGTH } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, Empty, Field, Loading, Notice, formatDate, humanize, useAction, useApiQuery } from '@/components/ui';
import type { TabProps } from './common';

interface Contact {
  partyId: string;
  fullName: string;
  partyRole: string;
  portalAccess: boolean;
  phone: string | null;
  optedIn: boolean;
  consentSource: 'STAFF_RECORDED' | 'PORTAL' | null;
  consentNote: string | null;
  consentAt: string | null;
  clientOptedOutAt: string | null;
}

interface UpdatesView {
  settings: { autoUpdates: boolean; whatsappReady: boolean };
  contacts: Contact[];
  updates: Array<{
    id: string;
    kind: string;
    kindLabel: string;
    body: string;
    audienceRoles: string[];
    createdAt: string;
    author: string | null;
    deliveries: Array<{ name: string; status: string; error: string | null; sentAt: string | null }>;
  }>;
}

const DELIVERY_LABEL: Record<string, string> = {
  PENDING: 'Waiting to send',
  SENDING: 'Sending',
  SENT: 'Sent on WhatsApp',
  FAILED: 'WhatsApp failed',
  NOT_CONFIGURED: 'Not sent: WhatsApp not set up',
  CANCELLED: 'Not sent: they opted out',
};

function Compose({ matterId, contacts, ready, onDone }: { matterId: string; contacts: Contact[]; ready: boolean; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const roles = [...new Set(contacts.map((c) => c.partyRole))];
  const [body, setBody] = useState('');
  const [audience, setAudience] = useState<string[]>(roles.includes('CLIENT') ? ['CLIENT'] : roles.slice(0, 1));
  const toggle = (r: string, on: boolean) => setAudience((p) => (on ? [...new Set([...p, r])] : p.filter((x) => x !== r)));
  const reach = contacts.filter((c) => audience.includes(c.partyRole) && c.optedIn).length;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ whatsappQueued: number }>(`matters/${matterId}/updates`, { body: { body, audienceRoles: audience } });
          await onDone();
          setBody('');
          return `Update posted to the portal.${r.whatsappQueued ? ` Going to ${r.whatsappQueued} ${r.whatsappQueued === 1 ? 'person' : 'people'} on WhatsApp.` : ' Nobody in this group has agreed to WhatsApp.'}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Update" hint="Plain facts the client needs: dates, next steps, what you need from them. Do not include advice or anything privileged.">
        <textarea rows={4} required minLength={10} maxLength={UPDATE_MAX_LENGTH} value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      <p className="meta">
        {body.length}/{UPDATE_MAX_LENGTH}
      </p>
      <fieldset className="field">
        <legend>Who gets it</legend>
        {roles.map((r) => (
          <Check key={r} label={humanize(r)} checked={audience.includes(r)} onChange={(v) => toggle(r, v)} />
        ))}
      </fieldset>
      <p className="hint">
        {reach
          ? `${reach} ${reach === 1 ? 'person' : 'people'} will also get it on WhatsApp.`
          : 'It will appear in their portal. Nobody in this group has agreed to WhatsApp.'}
        {reach && !ready ? ' WhatsApp is not set up on this server yet, so only the portal copy will reach them.' : ''}
      </p>
      <button className="btn" disabled={action.busy || audience.length === 0}>
        Send update
      </button>
    </form>
  );
}

function ConsentForm({ matterId, c, onDone }: { matterId: string; c: Contact; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [phone, setPhone] = useState(c.phone ?? '');
  const [note, setNote] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/parties/${c.partyId}/whatsapp`, {
            body: c.optedIn ? { optIn: false, consentNote: note || undefined } : { optIn: true, phone, consentNote: note },
          });
          await onDone();
          return c.optedIn ? `WhatsApp updates stopped for ${c.fullName}.` : `${c.fullName} will get updates on WhatsApp.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        {!c.optedIn ? (
          <Field label="WhatsApp number">
            <input type="tel" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0803 123 4567" />
          </Field>
        ) : null}
        <Field label={c.optedIn ? 'Why (optional)' : 'How they agreed'} hint={c.optedIn ? undefined : 'e.g. signed engagement letter on 3 Dec, or asked by phone on 5 Dec'} className="span-2">
          <input required={!c.optedIn} minLength={c.optedIn ? undefined : 5} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <button className={`btn btn-small${c.optedIn ? ' btn-secondary' : ''}`} disabled={action.busy}>
        {c.optedIn ? 'Stop WhatsApp updates' : 'Record agreement'}
      </button>
    </form>
  );
}

function AutoSetting({ matterId, on, onDone }: { matterId: string; on: boolean; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  return (
    <div>
      <ActionStatus error={action.error} message={action.message} />
      <Check
        label="Also send automatic updates: new or cancelled court dates, court outcomes, fee notes issued and payments received, property steps done, CAC filings made (only those already shared with the client)"
        checked={on}
        disabled={action.busy}
        onChange={(v) =>
          void action.run(async () => {
            await api(`matters/${matterId}/updates/settings`, { body: { autoUpdates: v } });
            await onDone();
            return v ? 'Automatic updates on.' : 'Automatic updates off.';
          })
        }
      />
    </div>
  );
}

export function UpdatesTab({ matterId }: TabProps) {
  const can = useCan();
  const q = useApiQuery<UpdatesView>(`matters/${matterId}/updates`);
  const canEdit = can('matter:update');
  const d = q.data;
  if (q.error) return <Notice tone="error">{q.error}</Notice>;
  if (!d) return <Loading />;
  return (
    <>
      {!d.settings.whatsappReady ? (
        <Notice tone="warn">
          WhatsApp is not set up on this LegalOS server yet. Updates still appear in the client&apos;s portal; WhatsApp messages wait as &quot;not
          set up&quot;.
        </Notice>
      ) : null}
      <section className="card" aria-labelledby="upd-h" data-testid="updates-compose">
        <h2 id="upd-h">Client updates</h2>
        <p className="hint">Every update goes into the client&apos;s portal. People who have agreed also get it on WhatsApp, with a link to the portal.</p>
        {d.contacts.length === 0 ? <Empty>Add the client on the People tab first.</Empty> : null}
        {canEdit && d.contacts.length ? <Compose matterId={matterId} contacts={d.contacts} ready={d.settings.whatsappReady} onDone={q.reload} /> : null}
        {canEdit ? <AutoSetting matterId={matterId} on={d.settings.autoUpdates} onDone={q.reload} /> : null}
      </section>

      <section className="card" aria-labelledby="wa-h" data-testid="whatsapp-contacts">
        <h2 id="wa-h">WhatsApp agreement</h2>
        <p className="hint">Only send WhatsApp updates to people who have agreed. Record how they agreed. A client who turns WhatsApp off in their portal can only turn it back on themselves.</p>
        <ul className="list">
          {d.contacts.map((c) => (
            <li key={c.partyId} style={{ display: 'block' }}>
              <div className="money-row">
                <div className="main">
                  <div className="title">{c.fullName}</div>
                  <div className="meta">
                    {humanize(c.partyRole)}
                    {c.phone ? ` · ${c.phone}` : ''}
                    {c.optedIn && c.consentAt ? ` · agreed ${formatDate(c.consentAt)}${c.consentSource === 'PORTAL' ? ' in their portal' : ''}` : ''}
                  </div>
                  {c.optedIn && c.consentNote ? <div className="meta">{c.consentNote}</div> : null}
                  {c.clientOptedOutAt && !c.optedIn ? <div className="meta">Turned off in their portal on {formatDate(c.clientOptedOutAt)}</div> : null}
                </div>
                <span className={`badge ${c.optedIn ? 'badge-ok' : ''}`}>{c.optedIn ? 'WhatsApp on' : 'Portal only'}</span>
              </div>
              {canEdit && !(c.clientOptedOutAt && !c.optedIn) ? (
                <Disclosure key={`${c.partyId}-${c.optedIn}`} summary={c.optedIn ? `Stop WhatsApp for ${c.fullName}` : `Record that ${c.fullName} agreed to WhatsApp`}>
                  <ConsentForm matterId={matterId} c={c} onDone={q.reload} />
                </Disclosure>
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      <section className="card" aria-labelledby="hist-h">
        <h2 id="hist-h">Sent</h2>
        {d.updates.length === 0 ? <Empty>No updates yet.</Empty> : null}
        <ul className="list" data-testid="updates-history">
          {d.updates.map((u) => (
            <li key={u.id} style={{ display: 'block' }}>
              <div className="title">{u.kindLabel}</div>
              <p style={{ whiteSpace: 'pre-wrap', margin: '0.25rem 0' }}>{u.body}</p>
              <div className="meta">
                {formatDate(u.createdAt, true)} · {u.author ?? 'Automatic'} · to {u.audienceRoles.map(humanize).join(', ')}
              </div>
              {u.deliveries.map((dl, i) => (
                <div key={i} className="meta">
                  {dl.name}: {DELIVERY_LABEL[dl.status] ?? dl.status}
                  {dl.sentAt ? ` ${formatDate(dl.sentAt, true)}` : ''}
                </div>
              ))}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
