'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Field, formatDate, useAction, useApiQuery } from '@/components/ui';

interface View {
  updates: Array<{ id: string; kindLabel: string; body: string; createdAt: string }>;
  whatsapp: { optedIn: boolean; phone: string | null } | null;
}

function WhatsappPreference({ matterId, w, onDone }: { matterId: string; w: NonNullable<View['whatsapp']>; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [phone, setPhone] = useState(w.phone ?? '');
  return (
    <form
      data-testid="portal-whatsapp"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`portal/matters/${matterId}/whatsapp`, { body: w.optedIn ? { optIn: false } : { optIn: true, phone } });
          await onDone();
          return w.optedIn ? 'WhatsApp updates turned off. You will still see updates here.' : 'You will get updates on WhatsApp.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <p className="meta">
        {w.optedIn
          ? `You get these updates on WhatsApp${w.phone ? ` at ${w.phone}` : ''}.`
          : 'Want these updates on WhatsApp too? We only send short updates with a link back here.'}
      </p>
      {!w.optedIn ? (
        <div className="form-grid">
          <Field label="Your WhatsApp number">
            <input type="tel" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0803 123 4567" />
          </Field>
        </div>
      ) : null}
      <button className={`btn btn-small${w.optedIn ? ' btn-secondary' : ''}`} disabled={action.busy}>
        {w.optedIn ? 'Turn off WhatsApp updates' : 'Get updates on WhatsApp'}
      </button>
    </form>
  );
}

/** Updates from the firm, newest first, and the client's own WhatsApp choice. */
export function PortalUpdates({ matterId }: { matterId: string }) {
  const q = useApiQuery<View>(`portal/matters/${matterId}/updates`);
  const d = q.data;
  if (!d || (!d.updates.length && !d.whatsapp)) return null;
  return (
    <section className="card" aria-labelledby="pu-h" data-testid="portal-updates">
      <h2 id="pu-h">Updates from your lawyer</h2>
      {d.updates.length === 0 ? <p className="meta">No updates yet.</p> : null}
      <ul className="list">
        {d.updates.slice(0, 20).map((u) => (
          <li key={u.id} style={{ display: 'block' }}>
            <div className="meta">
              {formatDate(u.createdAt, true)} · {u.kindLabel}
            </div>
            <p style={{ whiteSpace: 'pre-wrap', margin: '0.25rem 0 0' }}>{u.body}</p>
          </li>
        ))}
      </ul>
      {d.whatsapp ? <WhatsappPreference matterId={matterId} w={d.whatsapp} onDone={q.reload} /> : null}
    </section>
  );
}
