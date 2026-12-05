'use client';

import { useMemo, useState } from 'react';
import { ContractStatusSchema, ContractTypeSchema, extractTemplatePlaceholders } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import type { ContractsResponse, Row } from '@/lib/client/types';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  Options,
  formatDate,
  humanize,
  useAction,
  useApiQuery,
} from '@/components/ui';
import { ContractCard } from '@/components/contracts';

const SAMPLE = `SERVICE AGREEMENT

This Agreement is made on {{effectiveDate}} BETWEEN {{providerName}} ("the Provider") AND {{clientName}} ("the Client").

1. The Provider shall supply {{serviceDescription}}.
2. The fee is {{feeAmount}} payable within 30 days of invoice.
3. This Agreement is governed by the laws of Lagos State.`;

function TemplateForm({ onDone, existing }: { onDone: () => Promise<void>; existing?: Row }) {
  const { api } = useSession();
  const [name, setName] = useState('');
  const [type, setType] = useState('SERVICE_AGREEMENT');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState<string>(existing?.body ?? SAMPLE);
  const action = useAction();
  const fields = useMemo(() => extractTemplatePlaceholders(body), [body]);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (existing) {
            await api(`contract-templates/${existing.id}/versions`, { body: { body, description: description || undefined } });
          } else {
            await api('contract-templates', { body: { name, contractType: type, description: description || undefined, body } });
          }
          await onDone();
          return existing ? 'New version saved.' : 'Template saved.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      {!existing ? (
        <div className="form-grid">
          <Field label="Name">
            <input required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Type">
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <Options values={ContractTypeSchema.options} />
            </select>
          </Field>
        </div>
      ) : null}
      <Field label={existing ? 'What changed' : 'Description'}>
        <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} />
      </Field>
      <Field label="Text" hint="use {{fieldName}} for blanks to fill in">
        <textarea required minLength={20} rows={12} value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      <p className="hint">Fields: {fields.length ? fields.join(', ') : 'none'}</p>
      <button className="btn" disabled={action.busy}>
        {existing ? 'Save new version' : 'Save template'}
      </button>
    </form>
  );
}

function Templates() {
  const can = useCan();
  const { api } = useSession();
  const [showInactive, setShowInactive] = useState(false);
  const list = useApiQuery<{ templates: Row[] }>('contract-templates', { includeInactive: showInactive || undefined });
  const action = useAction();
  return (
    <section className="card">
      <div className="card-head">
        <h2>Templates</h2>
        <Check label="Show retired" checked={showInactive} onChange={setShowInactive} />
      </div>
      <ActionStatus error={action.error} message={action.message} />
      {list.error ? <Notice tone="error">{list.error}</Notice> : null}
      {list.data && list.data.templates.length === 0 ? <Empty>No templates yet.</Empty> : null}
      <ul className="list">
        {(list.data?.templates ?? []).map((t) => (
          <li key={t.id} style={{ display: 'block' }}>
            <div className="title">
              {t.name} <span className="badge">v{t.version}</span> {t.isActive ? null : <span className="badge">Retired</span>}
            </div>
            <div className="meta">
              {humanize(t.contractType)} · {(t.placeholders ?? []).length} fields · {formatDate(t.createdAt)}
            </div>
            {t.isActive && can('contract_template:manage') ? (
              <>
                <Disclosure summary="New version">
                  <TemplateForm existing={t} onDone={list.reload} />
                </Disclosure>
                <button
                  className="btn btn-secondary btn-small"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await api(`contract-templates/${t.id}/deactivate`, { body: {} });
                      await list.reload();
                      return 'Template retired.';
                    })
                  }
                >
                  Retire
                </button>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {can('contract_template:manage') ? (
        <Disclosure summary="New template">
          <TemplateForm onDone={list.reload} />
        </Disclosure>
      ) : null}
    </section>
  );
}

export default function ContractsPage() {
  const [status, setStatus] = useState('');
  const [type, setType] = useState('');
  const [expiring, setExpiring] = useState('');
  const list = useApiQuery<ContractsResponse>('contracts', {
    status: status || undefined,
    contractType: type || undefined,
    expiringWithinDays: expiring || undefined,
  });
  const s = list.data?.summary;
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Contracts</h1>
          <p>Add contracts from a Contracts matter&apos;s Contracts tab (hand a Property matter off to Contracts first). Expiry and notice dates become deadlines with reminders.</p>
        </div>
      </div>
      {s ? (
        <div className="stats">
          <div className="stat">
            <span className="value">{s.active}</span>
            <span className="label">Active</span>
          </div>
          <div className="stat">
            <span className="value">{s.expiringIn90Days}</span>
            <span className="label">Expiring in 90 days</span>
          </div>
          <div className="stat">
            <span className="value">{s.autoRenewing}</span>
            <span className="label">Auto-renewing</span>
          </div>
          <div className="stat">
            <span className="value">{s.awaitingKeyTermReview}</span>
            <span className="label">Key terms to review</span>
          </div>
        </div>
      ) : null}
      <section className="card">
        <h2>Register</h2>
        <div className="form-grid">
          <Field label="Status">
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any</option>
              <Options values={ContractStatusSchema.options} />
            </select>
          </Field>
          <Field label="Type">
            <select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">Any</option>
              <Options values={ContractTypeSchema.options} />
            </select>
          </Field>
          <Field label="Expiring within">
            <select value={expiring} onChange={(e) => setExpiring(e.target.value)}>
              <option value="">Any time</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="180">180 days</option>
            </select>
          </Field>
        </div>
        {list.error ? <Notice tone="error">{list.error}</Notice> : null}
        {list.loading && !list.data ? <Loading /> : null}
        {list.data && list.data.contracts.length === 0 ? <Empty>No contracts match.</Empty> : null}
        <ul className="list">
          {(list.data?.contracts ?? []).map((c) => (
            <ContractCard key={c.id} c={c} onDone={list.reload} showMatter />
          ))}
        </ul>
      </section>
      <Templates />
    </>
  );
}
