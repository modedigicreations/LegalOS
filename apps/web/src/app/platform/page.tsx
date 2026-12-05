'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import {
  ActionStatus,
  Empty,
  Field,
  Loading,
  Notice,
  formatDate,
  humanize,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { PlatformMfaCard, PlatformPasswordCard, type PlatformMe } from '@/components/PlatformSecurity';

interface WorkspaceRow {
  id: string;
  name: string;
  tenantType: string;
  jurisdiction: string;
  createdAt: string;
  suspendedAt: string | null;
  suspendedReason: string | null;
  activeStaff: number;
  matterCount: number;
  openObligations: number;
  lastActivityAt: string | null;
}

function SuspensionForm({
  workspace,
  onDone,
}: {
  workspace: WorkspaceRow;
  onDone: (message: string) => void;
}) {
  const { api } = useSession();
  const suspended = Boolean(workspace.suspendedAt);
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`platform/workspaces/${workspace.id}/${suspended ? 'reinstate' : 'suspend'}`, {
            body: suspended ? { totpCode: code } : { totpCode: code, reason },
          });
          onDone(
            suspended
              ? `${workspace.name} is active again.`
              : `${workspace.name} is suspended and its staff have been signed out.`,
          );
        });
      }}
    >
      <ActionStatus error={action.error} message={null} />
      {!suspended ? (
        <Field label="Reason" hint="recorded in the workspace's audit ledger">
          <textarea required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      ) : null}
      <Field label="Authenticator code">
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
      </Field>
      <button className={suspended ? 'btn' : 'btn btn-danger'} disabled={action.busy}>
        {suspended ? 'Reinstate workspace' : 'Suspend workspace'}
      </button>
    </form>
  );
}

function Workspaces() {
  const { data, error, loading, reload } = useApiQuery<WorkspaceRow[]>('platform/workspaces');
  const [openId, setOpenId] = useState<string | null>(null);
  // Lives above the list so it stays visible after the row's form closes.
  const [message, setMessage] = useState<string | null>(null);
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!data) return loading ? <Loading /> : null;
  const suspendedCount = data.filter((w) => w.suspendedAt).length;
  return (
    <>
      <p>
        {data.length} workspace{data.length === 1 ? '' : 's'}
        {suspendedCount ? `, ${suspendedCount} suspended` : ''}. You see counts only — never matter contents.
      </p>
      {message ? <Notice tone="ok">{message}</Notice> : null}
      {data.length === 0 ? <Empty>No workspaces yet.</Empty> : null}
      <div>
        {data.map((w) => (
          <section key={w.id} className="card" aria-label={w.name}>
            <div className="card-head">
              <h2>{w.name}</h2>
              {w.suspendedAt ? (
                <span className="badge badge-danger">Suspended</span>
              ) : (
                <span className="badge badge-ok">Active</span>
              )}
            </div>
            <p className="hint">
              {humanize(w.tenantType)} · {w.jurisdiction} · since {formatDate(w.createdAt)}
            </p>
            <div className="stats">
              {[
                ['Staff', w.activeStaff],
                ['Matters', w.matterCount],
                ['Open deadlines', w.openObligations],
                ['Last activity', formatDate(w.lastActivityAt)],
              ].map(([label, value]) => (
                <div className="stat" key={String(label)}>
                  <span className="value">{value}</span>
                  <span className="label">{label}</span>
                </div>
              ))}
            </div>
            {w.suspendedAt ? (
              <p>
                Suspended {formatDate(w.suspendedAt, true)}: {w.suspendedReason}
              </p>
            ) : null}
            {openId === w.id ? (
              <>
                <SuspensionForm
                  workspace={w}
                  onDone={(m) => {
                    setMessage(m);
                    setOpenId(null);
                    void reload();
                  }}
                />
                <button type="button" className="btn btn-secondary" onClick={() => setOpenId(null)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                aria-label={`${w.suspendedAt ? 'Reinstate' : 'Suspend'} ${w.name}`}
                onClick={() => {
                  setMessage(null);
                  setOpenId(w.id);
                }}
              >
                {w.suspendedAt ? 'Reinstate…' : 'Suspend…'}
              </button>
            )}
          </section>
        ))}
      </div>
    </>
  );
}

export default function PlatformHome() {
  const { data: me, error, reload } = useApiQuery<PlatformMe>('platform/me');
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!me) return <Loading />;
  return (
    <>
      <h1>Workspaces</h1>
      {me.mustChangePassword ? (
        <PlatformPasswordCard forced />
      ) : !me.mfaEnabled ? (
        <PlatformMfaCard onEnabled={() => void reload()} />
      ) : (
        <Workspaces />
      )}
    </>
  );
}
