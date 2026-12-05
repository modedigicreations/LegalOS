'use client';

import { useState } from 'react';
import { DueDiligenceStatusSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import { ActionStatus, Disclosure, Empty, Field, Options, StatusBadge, formatDate, humanize, useAction } from '@/components/ui';
import { VersionSelect, type Dossier, type TabProps } from './common';

function ItemEditor({ matterId, item, dossier, reload }: { matterId: string; item: Row; dossier: Dossier; reload: () => Promise<void> }) {
  const { api } = useSession();
  const [status, setStatus] = useState<string>(item.status);
  const [findings, setFindings] = useState<string>(item.findings_summary ?? '');
  const [evidence, setEvidence] = useState<string>(item.evidence_document_version_id ?? '');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/due-diligence/${item.id}`, {
            method: 'PATCH',
            body: {
              status,
              findingsSummary: findings || undefined,
              evidenceDocumentVersionId: evidence || undefined,
            },
          });
          await reload();
          return 'Saved.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Status">
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <Options values={DueDiligenceStatusSchema.options} />
        </select>
      </Field>
      <Field label="Findings">
        <textarea value={findings} onChange={(e) => setFindings(e.target.value)} maxLength={2000} />
      </Field>
      <VersionSelect
        dossier={dossier}
        value={evidence}
        onChange={setEvidence}
        label="Evidence"
        required={status === 'VERIFIED' && item.requires_evidence_document}
        hint={item.requires_evidence_document ? 'required to mark verified' : undefined}
      />
      <button className="btn btn-small" disabled={action.busy}>
        Save
      </button>
    </form>
  );
}

export function DiligenceTab({ matterId, dossier, reload }: TabProps) {
  const can = useCan();
  const items = dossier.dueDiligenceChecklist;
  const groups = [...new Set(items.map((i) => i.category))];
  if (!items.length) return <Empty>No due diligence checklist on this matter.</Empty>;
  return (
    <>
      {groups.map((g) => (
        <section className="card" key={g}>
          <h2>{humanize(g)}</h2>
          <ul className="list">
            {items
              .filter((i) => i.category === g)
              .map((i) => (
                <li key={i.id} style={{ display: 'block' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <div className="main">
                      <div className="title">{i.title}</div>
                      <div className="meta">
                        {i.code}
                        {i.authority_or_registry ? ` · ${i.authority_or_registry}` : ''}
                        {i.verified_at ? ` · verified ${formatDate(i.verified_at)}` : ''}
                      </div>
                      {i.findings_summary ? <p style={{ margin: '0.25rem 0 0' }}>{i.findings_summary}</p> : null}
                    </div>
                    <StatusBadge status={i.status} />
                  </div>
                  {can('matter:update') ? (
                    <Disclosure summary="Update">
                      <ItemEditor matterId={matterId} item={i} dossier={dossier} reload={reload} />
                    </Disclosure>
                  ) : null}
                </li>
              ))}
          </ul>
        </section>
      ))}
    </>
  );
}
