'use client';

import { useState } from 'react';
import { PartyRoleSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Options,
  formatDate,
  humanize,
  useAction,
} from '@/components/ui';
import { StaffSelect, type TabProps } from './common';

function AddParty({ matterId, reload }: TabProps) {
  const { api } = useSession();
  const [f, setF] = useState({ fullName: '', email: '', partyRole: 'CLIENT', organizationName: '', phoneWhatsapp: '', taxId: '', password: '' });
  const [portal, setPortal] = useState(true);
  const [intake, setIntake] = useState(true);
  const action = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/parties`, {
            body: {
              fullName: f.fullName,
              email: f.email,
              partyRole: f.partyRole,
              organizationName: f.organizationName || undefined,
              phoneWhatsapp: f.phoneWhatsapp || undefined,
              sensitiveTaxOrRegId: f.taxId || undefined,
              portalAccessEnabled: portal,
              canSubmitQuarantinedIntake: portal && intake,
              portalInitialPassword: portal && f.password ? f.password : undefined,
            },
          });
          setF((s) => ({ ...s, fullName: '', email: '', organizationName: '', phoneWhatsapp: '', taxId: '', password: '' }));
          await reload();
          return portal && f.password
            ? 'Party added. Share the sign-in email and temporary password with them securely.'
            : 'Party added.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Full name">
          <input required minLength={2} value={f.fullName} onChange={set('fullName')} />
        </Field>
        <Field label="Email">
          <input type="email" required value={f.email} onChange={set('email')} />
        </Field>
        <Field label="Role">
          <select value={f.partyRole} onChange={set('partyRole')}>
            <Options values={PartyRoleSchema.options} />
          </select>
        </Field>
        <Field label="Organisation">
          <input value={f.organizationName} onChange={set('organizationName')} />
        </Field>
        <Field label="WhatsApp number">
          <input type="tel" value={f.phoneWhatsapp} onChange={set('phoneWhatsapp')} placeholder="+234…" />
        </Field>
        <Field label="TIN / RC number" hint="stored encrypted">
          <input value={f.taxId} onChange={set('taxId')} />
        </Field>
      </div>
      <Check label="Give them access to the client portal" checked={portal} onChange={setPortal} />
      {portal ? (
        <>
          <Check label="Let them upload documents (held for your review first)" checked={intake} onChange={setIntake} />
          <Field label="Temporary portal password" hint="12+ characters; leave blank if they already have a portal account">
            <input type="password" autoComplete="new-password" minLength={12} value={f.password} onChange={set('password')} />
          </Field>
        </>
      ) : null}
      <button className="btn" disabled={action.busy}>
        Add party
      </button>
    </form>
  );
}

function AddTeamMember({ matterId, staff, reload }: TabProps) {
  const { api } = useSession();
  const [userId, setUserId] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!userId) throw new Error('Choose a colleague.');
          await api(`matters/${matterId}/team-members`, { body: { userId } });
          await reload();
          return 'Added to the matter team.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <StaffSelect staff={staff} value={userId} onChange={setUserId} label="Colleague" emptyLabel="Choose…" />
      <button className="btn btn-secondary" disabled={action.busy}>
        Add to team
      </button>
    </form>
  );
}

function AddWall({ matterId, staff, reload }: TabProps) {
  const { api } = useSession();
  const { profile } = useSession();
  const [userId, setUserId] = useState('');
  const [reason, setReason] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!userId) throw new Error('Choose who to wall off.');
          await api(`matters/${matterId}/ethical-walls`, { body: { excludedUserId: userId, reason } });
          setReason('');
          await reload();
          return 'Ethical wall in place. They can no longer see this matter.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <StaffSelect
        staff={staff.filter((s) => s.id !== profile?.user.id)}
        value={userId}
        onChange={setUserId}
        label="Wall off"
        emptyLabel="Choose…"
      />
      <Field label="Reason" hint="recorded in the audit log">
        <input required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <button className="btn btn-danger" disabled={action.busy}>
        Add ethical wall
      </button>
    </form>
  );
}

export function PeopleTab(props: TabProps) {
  const { dossier } = props;
  const can = useCan();
  return (
    <>
      <section className="card">
        <h2>Parties</h2>
        {dossier.parties.length === 0 ? <Empty>No parties yet.</Empty> : null}
        <ul className="list">
          {dossier.parties.map((p) => (
            <li key={p.id}>
              <div className="main">
                <div className="title">{p.full_name}</div>
                <div className="meta">
                  {p.email}
                  {p.organization_name ? ` · ${p.organization_name}` : ''}
                  {p.phone_whatsapp ? ` · ${p.phone_whatsapp}` : ''}
                  {p.sensitiveTaxOrRegId ? ` · TIN ${p.sensitiveTaxOrRegId}` : ''}
                </div>
              </div>
              <div className="side">
                <span className="badge badge-info">{humanize(p.party_role)}</span>
                {p.portal_access_enabled ? <span className="badge">Portal</span> : null}
              </div>
            </li>
          ))}
        </ul>
        {can('party:manage') ? (
          <Disclosure summary="Add a party">
            <AddParty {...props} />
          </Disclosure>
        ) : null}
      </section>

      {dossier.matter.is_restricted && can('matter:restrict') ? (
        <section className="card">
          <h2>Matter team</h2>
          <p className="hint">This matter is restricted. Only its team, its creator and managing partners can open it.</p>
          <AddTeamMember {...props} />
        </section>
      ) : null}

      <section className="card">
        <h2>Ethical walls</h2>
        {dossier.ethicalWalls.length === 0 ? <Empty>No one is walled off.</Empty> : null}
        <ul className="list">
          {dossier.ethicalWalls.map((w) => (
            <li key={w.id}>
              <div className="main">
                <div className="title">{w.excluded_name}</div>
                <div className="meta">
                  {w.reason} · {formatDate(w.created_at)}
                </div>
              </div>
            </li>
          ))}
        </ul>
        {can('ethical_wall:manage') ? (
          <Disclosure summary="Wall someone off">
            <AddWall {...props} />
          </Disclosure>
        ) : null}
      </section>
    </>
  );
}
