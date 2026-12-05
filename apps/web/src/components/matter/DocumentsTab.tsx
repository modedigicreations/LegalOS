'use client';

import { useState } from 'react';
import { DocumentCategorySchema, ObligationTypeSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import {
  ALLOWED_UPLOAD_TYPES,
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Options,
  StatusBadge,
  fileToBase64,
  formatDate,
  guessMimeType,
  humanize,
  saveBase64File,
  useAction,
} from '@/components/ui';
import { VISIBILITY_LABELS, VisibilityFields, type TabProps } from './common';

function UploadForm({ matterId, dossier, reload }: TabProps) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('OTHER');
  const [file, setFile] = useState<File | null>(null);
  const [parent, setParent] = useState('');
  const [hint, setHint] = useState('');
  const [scope, setScope] = useState('INTERNAL_ONLY');
  const [roles, setRoles] = useState<string[]>([]);
  const [formKey, setFormKey] = useState(0);
  const action = useAction();

  return (
    <form
      key={formKey}
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!file) throw new Error('Choose a file.');
          if (file.size > 20 * 1024 * 1024) throw new Error('Files must be 20 MB or smaller.');
          const res = await api<{ versionNo: number; sha256: string; aiExtraction?: { id: string } | null }>(
            `matters/${matterId}/documents`,
            {
              body: {
                title: title || file.name,
                fileName: file.name,
                mimeType: guessMimeType(file),
                category,
                contentBase64: await fileToBase64(file),
                extractedTextHint: hint || undefined,
                parentDocumentId: parent || undefined,
                visibilityScope: scope,
                visibleToPartyRoles: scope === 'SELECTED_PARTY_ROLES' ? roles : [],
              },
            },
          );
          setTitle('');
          setFile(null);
          setHint('');
          setParent('');
          setFormKey((k) => k + 1);
          await reload();
          return `Stored as version ${res.versionNo}. ${res.aiExtraction ? 'An AI summary is waiting for review below.' : ''}`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="File" hint="PDF, Word, text, PNG or JPEG, up to 20 MB">
        <input type="file" required accept={ALLOWED_UPLOAD_TYPES} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <div className="form-grid">
        <Field label="Title">
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={file?.name ?? ''} />
        </Field>
        <Field label="Category">
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <Options values={DocumentCategorySchema.options} />
          </select>
        </Field>
        <Field label="New version of" className="span-2">
          <select value={parent} onChange={(e) => setParent(e.target.value)}>
            <option value="">A new document</option>
            {dossier.documents.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title} (now v{d.current_version_no})
              </option>
            ))}
          </select>
        </Field>
      </div>
      <VisibilityFields scope={scope} roles={roles} onScope={setScope} onRoles={setRoles} />
      <Field label="Text for the AI summary" hint="optional — paste the text of a scanned document">
        <textarea value={hint} onChange={(e) => setHint(e.target.value)} maxLength={50000} />
      </Field>
      <button type="submit" className="btn" disabled={action.busy}>
        {action.busy ? 'Uploading…' : 'Upload to vault'}
      </button>
    </form>
  );
}

function VisibilityEditor({ matterId, doc, reload }: { matterId: string; doc: Row; reload: () => Promise<void> }) {
  const { api } = useSession();
  const [scope, setScope] = useState<string>(doc.visibility_scope);
  const [roles, setRoles] = useState<string[]>(doc.visible_to_party_roles ?? []);
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/documents/${doc.id}/visibility`, {
            method: 'PATCH',
            body: { visibilityScope: scope, visibleToPartyRoles: scope === 'SELECTED_PARTY_ROLES' ? roles : [] },
          });
          await reload();
          return 'Sharing updated.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <VisibilityFields scope={scope} roles={roles} onScope={setScope} onRoles={setRoles} />
      <button className="btn btn-secondary btn-small" disabled={action.busy}>
        Save sharing
      </button>
    </form>
  );
}

function AiReview({ matterId, ai, docTitle, reload }: { matterId: string; ai: Row; docTitle: string; reload: () => Promise<void> }) {
  const { api } = useSession();
  const can = useCan();
  const proposed: Row[] = Array.isArray(ai.proposed_obligations) ? ai.proposed_obligations : [];
  const [keep, setKeep] = useState<boolean[]>(proposed.map(() => true));
  const [notes, setNotes] = useState('');
  const action = useAction({ persist: true });
  const decide = (decision: 'VERIFIED' | 'REJECTED') =>
    action.run(async () => {
      const approvedObligations =
        decision === 'VERIFIED'
          ? proposed
              .filter((_, i) => keep[i])
              .filter((o) => ObligationTypeSchema.options.includes(o.obligationType))
              .map((o) => ({
                title: String(o.title),
                dueDateIso: String(o.dueDateIso),
                obligationType: o.obligationType,
                reminderChannels: ['EMAIL'],
              }))
          : undefined;
      await api(`matters/${matterId}/ai-extractions/${ai.id}/review`, {
        body: { decision, reviewerNotes: notes || undefined, approvedObligations },
      });
      await reload();
      return decision === 'VERIFIED' ? 'Verified.' : 'Rejected.';
    });

  return (
    <div className="card" style={{ background: 'var(--bg-subtle)' }}>
      <div className="card-head">
        <h3>{docTitle}</h3>
        <StatusBadge status={ai.review_status} />
      </div>
      <dl className="kv">
        <dt>Looks like</dt>
        <dd>{humanize(ai.proposed_classification)}</dd>
        <dt>Summary</dt>
        <dd>{ai.proposed_summary || '—'}</dd>
        {Array.isArray(ai.proposed_parties) && ai.proposed_parties.length ? (
          <>
            <dt>Parties</dt>
            <dd>{ai.proposed_parties.join(', ')}</dd>
          </>
        ) : null}
        {Array.isArray(ai.proposed_reference_numbers) && ai.proposed_reference_numbers.length ? (
          <>
            <dt>References</dt>
            <dd>{ai.proposed_reference_numbers.join(', ')}</dd>
          </>
        ) : null}
        {ai.confidence_score ? (
          <>
            <dt>Confidence</dt>
            <dd>{Math.round(Number(ai.confidence_score) * 100)}%</dd>
          </>
        ) : null}
      </dl>
      {ai.review_status === 'PENDING_REVIEW' && can('ai:review_verify') ? (
        <>
          {proposed.length ? (
            <fieldset style={{ marginBlockStart: '0.75rem' }}>
              <legend>Deadlines to create</legend>
              {proposed.map((o, i) => (
                <Check
                  key={i}
                  label={`${o.title} — ${formatDate(o.dueDateIso)}`}
                  checked={keep[i] ?? false}
                  onChange={(v) => setKeep((k) => k.map((x, j) => (j === i ? v : x)))}
                />
              ))}
            </fieldset>
          ) : null}
          <Field label="Notes">
            <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
          </Field>
          <ActionStatus error={action.error} message={action.message} />
          <div className="row-actions">
            <button className="btn" disabled={action.busy} onClick={() => void decide('VERIFIED')}>
              Verify
            </button>
            <button className="btn btn-secondary" disabled={action.busy} onClick={() => void decide('REJECTED')}>
              Reject
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

export function DocumentsTab(props: TabProps) {
  const { matterId, dossier, reload } = props;
  const { api } = useSession();
  const can = useCan();
  const download = useAction();
  const pending = dossier.aiExtractions.filter((a) => a.review_status === 'PENDING_REVIEW');
  const titleOf = (docId: string) => dossier.documents.find((d) => d.id === docId)?.title ?? 'Document';

  return (
    <>
      {can('vault:upload') ? (
        <Disclosure summary="Upload a document">
          <UploadForm {...props} />
        </Disclosure>
      ) : null}

      {pending.length ? (
        <section className="card" aria-labelledby="ai-queue">
          <h2 id="ai-queue">AI summaries to review ({pending.length})</h2>
          <p className="hint">Nothing from an AI summary is relied on or shown to clients until someone verifies it.</p>
          {pending.map((ai) => (
            <AiReview key={ai.id} matterId={matterId} ai={ai} docTitle={titleOf(ai.document_id)} reload={reload} />
          ))}
        </section>
      ) : null}

      <section className="card" aria-labelledby="vault">
        <h2 id="vault">Vault</h2>
        <ActionStatus error={download.error} message={null} />
        {dossier.documents.length === 0 ? <Empty>No documents yet.</Empty> : null}
        <ul className="list">
          {dossier.documents.map((d) => {
            const versions = dossier.documentVersions.filter((v) => v.document_id === d.id);
            return (
              <li key={d.id} style={{ display: 'block' }}>
                <div className="title">{d.title}</div>
                <div className="meta">
                  {humanize(d.category)} · v{d.current_version_no} · {VISIBILITY_LABELS[d.visibility_scope] ?? d.visibility_scope}
                  {d.visibility_scope === 'SELECTED_PARTY_ROLES' && d.visible_to_party_roles?.length
                    ? ` (${d.visible_to_party_roles.map(humanize).join(', ')})`
                    : ''}
                </div>
                <ul className="list">
                  {versions.map((v) => (
                    <li key={v.id}>
                      <div className="main">
                        <div>
                          v{v.version_no} · {v.file_name}
                        </div>
                        <div className="meta">
                          {formatDate(v.created_at, true)} · {Math.ceil(Number(v.byte_size) / 1024)} KB ·{' '}
                          <span className="mono" title="SHA-256">
                            {String(v.sha256_hex).slice(0, 16)}…
                          </span>
                        </div>
                      </div>
                      <button
                        className="btn btn-secondary btn-small"
                        disabled={download.busy}
                        onClick={() =>
                          void download.run(async () => {
                            const f = await api<{ fileName: string; mimeType: string; contentBase64: string }>(
                              `matters/${matterId}/documents/${d.id}/versions/${v.id}/download`,
                            );
                            saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                          })
                        }
                      >
                        Download
                      </button>
                    </li>
                  ))}
                </ul>
                {can('party_visibility:grant') ? (
                  <Disclosure summary="Sharing">
                    <VisibilityEditor matterId={matterId} doc={d} reload={reload} />
                  </Disclosure>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {dossier.aiExtractions.some((a) => a.review_status !== 'PENDING_REVIEW') ? (
        <Disclosure summary="Reviewed AI summaries">
          {dossier.aiExtractions
            .filter((a) => a.review_status !== 'PENDING_REVIEW')
            .map((ai) => (
              <AiReview key={ai.id} matterId={matterId} ai={ai} docTitle={titleOf(ai.document_id)} reload={reload} />
            ))}
        </Disclosure>
      ) : null}
    </>
  );
}
