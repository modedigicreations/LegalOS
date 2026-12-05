'use client';

import { useState } from 'react';
import { DocumentCategorySchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import { ActionStatus, Disclosure, Empty, Field, Options, StatusBadge, formatDate, humanize, useAction } from '@/components/ui';
import { VisibilityFields, type TabProps } from './common';

function Review({ matterId, drop, reload }: { matterId: string; drop: Row; reload: () => Promise<void> }) {
  const { api } = useSession();
  const [category, setCategory] = useState(drop.purpose === 'PAYMENT_RECEIPT' ? 'PAYMENT_RECEIPT' : drop.purpose === 'KYC_DOCUMENT' ? 'IDENTITY_KYC' : drop.purpose === 'SURVEY_PLAN_SUBMISSION' ? 'SURVEY_PLAN' : 'OTHER');
  const [scope, setScope] = useState('INTERNAL_ONLY');
  const [roles, setRoles] = useState<string[]>(['CLIENT', 'BUYER', 'SELLER']);
  const action = useAction({ persist: true });
  const decide = (decision: 'PROMOTED_TO_VAULT' | 'REJECTED') =>
    action.run(async () => {
      await api(`matters/${matterId}/intake-drops/${drop.id}/review`, {
        body: { decision, category, visibilityScope: scope, visibleToPartyRoles: roles },
      });
      await reload();
      return decision === 'REJECTED' ? 'Rejected.' : 'Moved into the vault.';
    });
  return (
    <>
      <ActionStatus error={action.error} message={action.message} />
      <Field label="File as">
        <select value={category} onChange={(e) => setCategory(e.target.value)}>
          <Options values={DocumentCategorySchema.options} />
        </select>
      </Field>
      <VisibilityFields scope={scope} roles={roles} onScope={setScope} onRoles={setRoles} />
      <div className="row-actions">
        <button className="btn" disabled={action.busy} onClick={() => void decide('PROMOTED_TO_VAULT')}>
          Accept into vault
        </button>
        <button className="btn btn-secondary" disabled={action.busy} onClick={() => void decide('REJECTED')}>
          Reject
        </button>
      </div>
    </>
  );
}

export function IntakeTab({ matterId, dossier, reload }: TabProps) {
  const can = useCan();
  const drops = dossier.portalIntakeDrops;
  return (
    <section className="card">
      <h2>Uploads from the client portal</h2>
      <p className="hint">Files clients upload are quarantined until someone here accepts them.</p>
      {drops.length === 0 ? <Empty>No uploads yet.</Empty> : null}
      <ul className="list">
        {drops.map((d) => (
          <li key={d.id} style={{ display: 'block' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div className="main">
                <div className="title">{d.title}</div>
                <div className="meta">
                  {humanize(d.purpose)} · {d.file_name} · {Math.ceil(Number(d.byte_size) / 1024)} KB
                </div>
                <div className="meta">
                  From {d.submitter_name} ({humanize(d.party_role)}) · {formatDate(d.created_at, true)}
                </div>
                {d.notes ? <p style={{ margin: '0.25rem 0 0' }}>{d.notes}</p> : null}
              </div>
              <StatusBadge status={d.status} />
            </div>
            {d.status === 'QUARANTINED_PENDING_REVIEW' && can('portal_intake:review') ? (
              <Disclosure summary="Review">
                <Review matterId={matterId} drop={d} reload={reload} />
              </Disclosure>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
