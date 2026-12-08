'use client';

import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CurrencyCodeSchema, JurisdictionCodeSchema } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan, useTenantOverview } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import {
  ActionStatus,
  Check,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  Options,
  StatusBadge,
  formatDate,
  formatMoney,
  toMinor,
  useAction,
  useApiQuery,
} from '@/components/ui';

function CreateMatter({ onCreated }: { onCreated: (id: string) => void }) {
  const { api } = useSession();
  const overview = useTenantOverview();
  const modules = overview.data?.enabledModules ?? ['PROPERTY'];
  const [f, setF] = useState({
    title: '',
    referenceCode: '',
    module: '',
    jurisdiction: '',
    currency: '',
    description: '',
    propertyAddress: '',
    titleType: 'Certificate of Occupancy',
    titleReferenceNumber: '',
    surveyPlanNumber: '',
    localGovernmentArea: '',
    stateOrRegion: 'Lagos',
    price: '',
  });
  const [restricted, setRestricted] = useState(false);
  const [seedPack, setSeedPack] = useState(true);
  const can = useCan();
  const compliance = useApiQuery<{ settings: { requireConflictCheck: boolean } }>('compliance/overview');
  const checks = useApiQuery<{ checks: Array<{ id: string; description: string; usable: boolean; createdAt: string }> }>(
    can('conflict:search') ? 'compliance/conflict-checks' : null,
  );
  const usable = (checks.data?.checks ?? []).filter((c) => c.usable);
  const required = compliance.data?.settings.requireConflictCheck ?? false;
  const [checkId, setCheckId] = useState('');
  const action = useAction();
  const module = f.module || (modules.includes('PROPERTY') ? 'PROPERTY' : modules[0]) || 'PROPERTY';
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const body: Record<string, unknown> = {
            title: f.title,
            referenceCode: f.referenceCode,
            module,
            jurisdiction: f.jurisdiction || overview.data?.tenant.jurisdiction || 'NG',
            currency: f.currency || overview.data?.tenant.default_currency || 'NGN',
            description: f.description || undefined,
            isRestricted: restricted,
            conflictCheckId: checkId || undefined,
          };
          if (module === 'PROPERTY') {
            body.propertyDetails = {
              propertyAddress: f.propertyAddress,
              titleType: f.titleType,
              titleReferenceNumber: f.titleReferenceNumber || undefined,
              surveyPlanNumber: f.surveyPlanNumber || undefined,
              localGovernmentArea: f.localGovernmentArea || undefined,
              stateOrRegion: f.stateOrRegion || 'Lagos',
              agreedPurchasePriceMinor: toMinor(f.price || '0'),
              seedDefaultConveyancingPack: seedPack,
            };
          }
          const res = await api<{ matterId: string }>('matters', { body });
          onCreated(res.matterId);
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Title" className="span-2">
          <input required minLength={3} value={f.title} onChange={set('title')} placeholder="Purchase of 12 Bourdillon Rd" />
        </Field>
        <Field label="Reference">
          <input required minLength={3} value={f.referenceCode} onChange={set('referenceCode')} placeholder="PROP-2026-014" />
        </Field>
        <Field label="Practice area">
          <select value={module} onChange={set('module')}>
            <Options values={modules} />
          </select>
        </Field>
        <Field label="Jurisdiction">
          <select value={f.jurisdiction || overview.data?.tenant.jurisdiction || 'NG'} onChange={set('jurisdiction')}>
            <Options values={JurisdictionCodeSchema.options} labels={{ NG: 'Nigeria', GB: 'UK', KE: 'Kenya', ZA: 'South Africa', US: 'USA', GLOBAL: 'Global' }} />
          </select>
        </Field>
        <Field label="Currency">
          <select value={f.currency || overview.data?.tenant.default_currency || 'NGN'} onChange={set('currency')}>
            <Options values={CurrencyCodeSchema.options} labels={{ NGN: 'NGN', USD: 'USD', GBP: 'GBP', EUR: 'EUR' }} />
          </select>
        </Field>
        <Field label="Description" className="span-2">
          <textarea value={f.description} onChange={set('description')} maxLength={2000} />
        </Field>
      </div>
      {module === 'PROPERTY' ? (
        <fieldset>
          <legend>Property</legend>
          <div className="form-grid">
            <Field label="Property address" className="span-2">
              <input required minLength={5} value={f.propertyAddress} onChange={set('propertyAddress')} />
            </Field>
            <Field label="Title type">
              <input required minLength={2} value={f.titleType} onChange={set('titleType')} />
            </Field>
            <Field label="Title reference">
              <input value={f.titleReferenceNumber} onChange={set('titleReferenceNumber')} />
            </Field>
            <Field label="Survey plan no.">
              <input value={f.surveyPlanNumber} onChange={set('surveyPlanNumber')} />
            </Field>
            <Field label="LGA">
              <input value={f.localGovernmentArea} onChange={set('localGovernmentArea')} />
            </Field>
            <Field label="State">
              <input value={f.stateOrRegion} onChange={set('stateOrRegion')} />
            </Field>
            <Field label="Agreed price">
              <input inputMode="decimal" value={f.price} onChange={set('price')} placeholder="250,000,000" />
            </Field>
          </div>
          <Check
            label="Add the standard Nigerian conveyancing checklist and milestones"
            checked={seedPack}
            onChange={setSeedPack}
          />
        </fieldset>
      ) : null}
      {required || usable.length ? (
        <Field
          label={required ? 'Conflict check' : 'Conflict check (optional)'}
          hint={
            usable.length
              ? 'Cleared or waived checks from the last 90 days that have not been used'
              : 'No cleared check is ready. Run one on the Compliance page first.'
          }
        >
          <select required={required} value={checkId} onChange={(e) => setCheckId(e.target.value)} data-testid="matter-conflict-check">
            <option value="">{required ? 'Choose a check' : 'None'}</option>
            {usable.map((c) => (
              <option key={c.id} value={c.id}>
                {c.description} ({formatDate(c.createdAt)})
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <Check
        label="Restricted — only the team I add can see this matter"
        checked={restricted}
        onChange={setRestricted}
      />
      <button type="submit" className="btn" disabled={action.busy}>
        {action.busy ? 'Creating…' : 'Create matter'}
      </button>
    </form>
  );
}

function MattersInner() {
  const params = useSearchParams();
  const router = useRouter();
  const can = useCan();
  const { data, error, loading } = useApiQuery<{ matters: Row[] }>('matters');
  const [q, setQ] = useState('');
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.matters ?? []).filter(
      (m) =>
        !needle ||
        [m.title, m.reference_code, m.property_address].some((v) => String(v ?? '').toLowerCase().includes(needle)),
    );
  }, [data, q]);

  return (
    <>
      <div className="page-head">
        <h1 id="main-heading">Matters</h1>
      </div>
      {can('matter:create') ? (
        <Disclosure summary="Open a new matter" open={params.get('new') === '1'}>
          <CreateMatter onCreated={(id) => router.push(`/workspace/matters/${id}`)} />
        </Disclosure>
      ) : null}
      <div className="card">
        <Field label="Search">
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title, reference or address" />
        </Field>
        {error ? <Notice tone="error">{error}</Notice> : null}
        {loading && !data ? <Loading /> : null}
        {data && filtered.length === 0 ? <Empty>No matters found.</Empty> : null}
        <ul className="list">
          {filtered.map((m) => (
            <li key={m.id}>
              <Link className="main row-link" href={`/workspace/matters/${m.id}`}>
                <div className="title">{m.title}</div>
                <div className="meta">
                  {m.reference_code} · {m.module} · {m.jurisdiction}
                  {m.property_address ? ` · ${m.property_address}` : ''}
                </div>
                <div className="meta">
                  {m.document_count} documents
                  {Number(m.total_milestones) ? ` · ${m.verified_milestones}/${m.total_milestones} milestones verified` : ''}
                  {m.agreed_purchase_price_minor ? ` · ${formatMoney(m.agreed_purchase_price_minor, m.currency)}` : ''}
                </div>
              </Link>
              <div className="side">
                {m.is_restricted ? <span className="badge">Restricted</span> : null}
                {Number(m.pending_ai_reviews) ? (
                  <span className="badge badge-warn">{m.pending_ai_reviews} AI to review</span>
                ) : null}
                <StatusBadge status={m.status} />
              </div>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}

export default function MattersPage() {
  return (
    <Suspense fallback={<Loading />}>
      <MattersInner />
    </Suspense>
  );
}
