'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { ContractTypeSchema, extractTemplatePlaceholders } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan, type StaffMember } from '@/lib/client/hooks';
import type { ContractItem, Row } from '@/lib/client/types';
import {
  ActionStatus,
  Check,
  Disclosure,
  Field,
  Options,
  StatusBadge,
  formatDate,
  formatMoney,
  humanize,
  toMinor,
  useAction,
  useApiQuery,
} from './ui';
import { StaffSelect } from './matter/common';

/* ---------- create ---------- */

function TermsFields({ t, set }: { t: Record<string, string>; set: (k: string, v: string) => void }) {
  return (
    <div className="form-grid">
      <Field label="Starts">
        <input type="date" value={t.effectiveDate ?? ''} onChange={(e) => set('effectiveDate', e.target.value)} />
      </Field>
      <Field label="Ends">
        <input type="date" value={t.expiryDate ?? ''} onChange={(e) => set('expiryDate', e.target.value)} />
      </Field>
      <Field label="Notice period (days)">
        <input inputMode="numeric" value={t.noticePeriodDays ?? ''} onChange={(e) => set('noticePeriodDays', e.target.value)} />
      </Field>
      <Field label="Renews for (months)" hint="if it auto-renews">
        <input inputMode="numeric" value={t.renewalTermMonths ?? ''} onChange={(e) => set('renewalTermMonths', e.target.value)} />
      </Field>
      <Field label="Contract value">
        <input inputMode="decimal" value={t.value ?? ''} onChange={(e) => set('value', e.target.value)} />
      </Field>
      <Field label="Governing law">
        <input value={t.governingLaw ?? ''} onChange={(e) => set('governingLaw', e.target.value)} placeholder="Laws of Lagos State" />
      </Field>
    </div>
  );
}

function termsBody(t: Record<string, string>, autoRenews: boolean) {
  const int = (v?: string) => (v && v.trim() ? Number(v) : undefined);
  return {
    effectiveDate: t.effectiveDate || undefined,
    expiryDate: t.expiryDate || undefined,
    noticePeriodDays: int(t.noticePeriodDays),
    renewalTermMonths: autoRenews ? int(t.renewalTermMonths) : undefined,
    autoRenews,
    contractValueMinor: t.value ? toMinor(t.value) : undefined,
    governingLaw: t.governingLaw || undefined,
  };
}

export function NewContractForm({
  matterId,
  staff,
  onDone,
}: {
  matterId: string;
  staff: StaffMember[];
  onDone: () => Promise<void>;
}) {
  const { api } = useSession();
  const templates = useApiQuery<{ templates: Row[] }>('contract-templates');
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [type, setType] = useState('SERVICE_AGREEMENT');
  const [owner, setOwner] = useState('');
  const [terms, setTerms] = useState<Record<string, string>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [autoRenews, setAutoRenews] = useState(false);
  const action = useAction();
  const template = templates.data?.templates.find((t) => t.id === templateId);
  const placeholders = useMemo(() => (template ? extractTemplatePlaceholders(String(template.body)) : []), [template]);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const common = {
            title,
            counterpartyName: counterparty,
            ownerUserId: owner || undefined,
            ...termsBody(terms, autoRenews),
          };
          if (templateId) {
            await api(`matters/${matterId}/contracts/from-template`, { body: { ...common, templateId, values } });
          } else {
            await api(`matters/${matterId}/contracts`, { body: { ...common, contractType: type } });
          }
          setTitle('');
          setCounterparty('');
          setTerms({});
          setValues({});
          await onDone();
          return 'Contract saved as a draft.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Start from">
        <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
          <option value="">Record an existing contract</option>
          {(templates.data?.templates ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              Template: {t.name} (v{t.version})
            </option>
          ))}
        </select>
      </Field>
      <div className="form-grid">
        <Field label="Title">
          <input required minLength={2} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Counterparty">
          <input required minLength={2} value={counterparty} onChange={(e) => setCounterparty(e.target.value)} />
        </Field>
        {!templateId ? (
          <Field label="Type">
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <Options values={ContractTypeSchema.options} />
            </select>
          </Field>
        ) : null}
        <StaffSelect staff={staff} value={owner} onChange={setOwner} label="Contract owner" />
      </div>
      {placeholders.length ? (
        <fieldset>
          <legend>Fill in the template</legend>
          <div className="form-grid">
            {placeholders.map((p) => (
              <Field key={p} label={humanize(p.replace(/([a-z])([A-Z])/g, '$1_$2'))}>
                <input required value={values[p] ?? ''} onChange={(e) => setValues((v) => ({ ...v, [p]: e.target.value }))} />
              </Field>
            ))}
          </div>
        </fieldset>
      ) : null}
      <TermsFields t={terms} set={(k, v) => setTerms((s) => ({ ...s, [k]: v }))} />
      <Check label="Renews automatically unless notice is given" checked={autoRenews} onChange={setAutoRenews} />
      <button className="btn" disabled={action.busy}>
        Save draft
      </button>
    </form>
  );
}

/* ---------- one contract ---------- */

function KeyTermsReview({ c, onDone }: { c: ContractItem; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const p = (c.proposedKeyTerms ?? {}) as Row;
  const [t, setT] = useState<Record<string, string>>({
    effectiveDate: p.effectiveDate ?? '',
    expiryDate: p.expiryDate ?? '',
    noticePeriodDays: p.noticePeriodDays != null ? String(p.noticePeriodDays) : '',
    renewalTermMonths: p.renewalTermMonths != null ? String(p.renewalTermMonths) : '',
    value: p.contractValueMinor != null ? String(Number(p.contractValueMinor) / 100) : '',
    governingLaw: p.governingLaw ?? '',
  });
  const [autoRenews, setAutoRenews] = useState<boolean>(Boolean(p.autoRenews));
  const action = useAction({ persist: true });
  const decide = (decision: 'EDITED_AND_VERIFIED' | 'REJECTED') =>
    action.run(async () => {
      await api(`matters/${c.matterId}/contracts/${c.id}/key-terms/review`, {
        body: decision === 'REJECTED' ? { decision } : { decision, approved: termsBody(t, autoRenews) },
      });
      await onDone();
      return decision === 'REJECTED' ? 'Proposal rejected.' : 'Key terms verified and applied.';
    });
  return (
    <>
      <p className="hint">AI read these terms from the contract. Check them against the document before verifying.</p>
      {Array.isArray(p.parties) && p.parties.length ? <p>Parties found: {p.parties.join(' · ')}</p> : null}
      {Array.isArray(p.citations) && p.citations.length ? (
        <ul className="list">
          {p.citations.map((ci: Row, i: number) => (
            <li key={i}>
              <div className="main">
                <div className="meta">{humanize(ci.field)}</div>
                <div>“{ci.excerpt}”</div>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <TermsFields t={t} set={(k, v) => setT((s) => ({ ...s, [k]: v }))} />
      <Check label="Renews automatically" checked={autoRenews} onChange={setAutoRenews} />
      <ActionStatus error={action.error} message={action.message} />
      <div className="row-actions">
        <button type="button" className="btn" disabled={action.busy} onClick={() => void decide('EDITED_AND_VERIFIED')}>
          Verify and apply
        </button>
        <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={() => void decide('REJECTED')}>
          Reject
        </button>
      </div>
    </>
  );
}

export function ContractCard({ c, onDone, showMatter }: { c: ContractItem; onDone: () => Promise<void>; showMatter?: boolean }) {
  const { api } = useSession();
  const can = useCan();
  const [reason, setReason] = useState('');
  const [text, setText] = useState('');
  const action = useAction({ persist: true });
  const base = `matters/${c.matterId}/contracts/${c.id}`;
  return (
    <li style={{ display: 'block' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
        <div className="main">
          <div className="title">{c.title}</div>
          <div className="meta">
            {humanize(c.contractType)} · {c.counterpartyName}
            {showMatter && c.matterReference ? (
              <>
                {' · '}
                <Link href={`/workspace/matters/${c.matterId}?tab=contracts`}>{c.matterReference}</Link>
              </>
            ) : null}
          </div>
          <div className="meta">
            {c.effectiveDate ? `${formatDate(c.effectiveDate)} → ` : ''}
            {c.expiryDate ? formatDate(c.expiryDate) : 'no end date'}
            {c.autoRenews ? ` · auto-renews ${c.renewalTermMonths ?? ''}m` : ''}
            {c.noticeDeadline ? ` · notice by ${formatDate(c.noticeDeadline)}` : ''}
            {c.contractValueMinor !== null ? ` · ${formatMoney(c.contractValueMinor, c.currency)}` : ''}
          </div>
          {c.statusNote ? <div className="meta">{c.statusNote}</div> : null}
        </div>
        <div className="side">
          {c.daysToExpiry !== null && c.status === 'ACTIVE' && c.daysToExpiry <= 90 ? (
            <span className="badge badge-warn">{c.daysToExpiry}d left</span>
          ) : null}
          {c.keyTermsStatus === 'PENDING_REVIEW' ? <span className="badge badge-warn">Key terms to review</span> : null}
          <StatusBadge status={c.status} />
        </div>
      </div>
      <ActionStatus error={action.error} message={action.message} />
      {c.keyTermsStatus === 'PENDING_REVIEW' && can('ai:review_verify') ? (
        <Disclosure summary="Review AI-read key terms">
          <KeyTermsReview c={c} onDone={onDone} />
        </Disclosure>
      ) : null}
      {(c.status === 'DRAFT' || c.status === 'ACTIVE') && (can('matter:update') || can('contract:approve')) ? (
        <Disclosure summary="Actions">
          {c.status === 'DRAFT' && can('contract:approve') ? (
            <div className="row-actions" style={{ marginBlockEnd: '1rem' }}>
              <button
                className="btn"
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await api(`${base}/activate`, { body: {} });
                    await onDone();
                    return 'Contract is active. Expiry and notice deadlines are on the deadlines list.';
                  })
                }
              >
                Approve and activate
              </button>
            </div>
          ) : null}
          {can('matter:update') ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void action.run(async () => {
                  await api(`${base}/key-terms/extract`, { body: text.trim() ? { extractedText: text } : {} });
                  await onDone();
                  return 'Key terms read. Review them above.';
                });
              }}
            >
              <Field label="Read key terms with AI" hint="uses the linked document, or paste the text">
                <textarea value={text} onChange={(e) => setText(e.target.value)} />
              </Field>
              <button className="btn btn-secondary btn-small" disabled={action.busy}>
                Read key terms
              </button>
            </form>
          ) : null}
          {c.status === 'ACTIVE' && can('contract:approve') ? (
            <form
              style={{ marginBlockStart: '1rem' }}
              onSubmit={(e) => {
                e.preventDefault();
                void action.run(async () => {
                  await api(`${base}/terminate`, { body: { reason } });
                  await onDone();
                  return 'Contract terminated.';
                });
              }}
            >
              <Field label="Terminate — reason">
                <input required minLength={5} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <button className="btn btn-danger btn-small" disabled={action.busy}>
                Terminate
              </button>
            </form>
          ) : null}
        </Disclosure>
      ) : null}
    </li>
  );
}
