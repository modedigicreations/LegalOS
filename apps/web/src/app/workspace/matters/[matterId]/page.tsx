'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { useTenantOverview } from '@/lib/client/hooks';
import { Loading, Notice, StatusBadge, formatMoney, useApiQuery } from '@/components/ui';
import type { Dossier } from '@/components/matter/common';
import { OverviewTab } from '@/components/matter/OverviewTab';
import { DocumentsTab } from '@/components/matter/DocumentsTab';
import { DiligenceTab } from '@/components/matter/DiligenceTab';
import { MilestonesTab } from '@/components/matter/MilestonesTab';
import { DeadlinesTab } from '@/components/matter/DeadlinesTab';
import { CourtTab } from '@/components/matter/CourtTab';
import { EvidenceTab } from '@/components/matter/EvidenceTab';
import { SignaturesTab } from '@/components/matter/SignaturesTab';
import { CompletionTab } from '@/components/matter/CompletionTab';
import { CacTab } from '@/components/matter/CacTab';
import { UpdatesTab } from '@/components/matter/UpdatesTab';
import { ComplianceTab } from '@/components/matter/ComplianceTab';
import { ClientMoneyTab } from '@/components/matter/ClientMoneyTab';
import { FeesTab } from '@/components/matter/FeesTab';
import { MatterContractsTab } from '@/components/matter/MatterContractsTab';
import { PeopleTab } from '@/components/matter/PeopleTab';
import { IntakeTab } from '@/components/matter/IntakeTab';
import { ActivityTab } from '@/components/matter/ActivityTab';

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'documents', label: 'Documents' },
  { id: 'signatures', label: 'Signatures' },
  { id: 'completion', label: 'Completion', propertyOnly: true },
  { id: 'diligence', label: 'Due diligence', propertyOnly: true },
  { id: 'milestones', label: 'Milestones & payments' },
  { id: 'court', label: 'Court' },
  { id: 'evidence', label: 'Evidence & bundles' },
  { id: 'deadlines', label: 'Deadlines' },
  { id: 'fees', label: 'Fees' },
  { id: 'money', label: 'Client money' },
  { id: 'contracts', label: 'Contracts', contractsOnly: true },
  { id: 'cac', label: 'Company secretarial', corporateOnly: true },
  { id: 'updates', label: 'Client updates' },
  { id: 'compliance', label: 'Compliance' },
  { id: 'people', label: 'People' },
  { id: 'intake', label: 'Client uploads' },
  { id: 'activity', label: 'Activity' },
] as const;

function MatterInner() {
  const { matterId } = useParams<{ matterId: string }>();
  const params = useSearchParams();
  const { data, error, loading, reload } = useApiQuery<Dossier>(`matters/${matterId}`);
  const overview = useTenantOverview();
  const staff = overview.data?.staffRoster ?? [];

  if (error && !data) {
    return (
      <>
        <p className="crumbs">
          <Link href="/workspace/matters">← Matters</Link>
        </p>
        <Notice tone="error">{error}</Notice>
      </>
    );
  }
  if (loading && !data) return <Loading />;
  if (!data) return null;

  const isProperty = data.matter.module === 'PROPERTY';
  const isContracts = data.matter.module === 'CONTRACTS';
  const isCorporate = isContracts || data.matter.module === 'COMPLIANCE';
  const tabs = TABS.filter(
    (t) =>
      (!('propertyOnly' in t) || isProperty) &&
      (!('contractsOnly' in t) || isContracts) &&
      (!('corporateOnly' in t) || isCorporate),
  );
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'overview';
  const props = { matterId, dossier: data, reload, staff };
  const pendingAi = data.aiExtractions.filter((a) => a.review_status === 'PENDING_REVIEW').length;
  const pendingIntake = data.portalIntakeDrops.filter((d) => d.status === 'QUARANTINED_PENDING_REVIEW').length;

  return (
    <>
      <p className="crumbs">
        <Link href="/workspace/matters">← Matters</Link>
      </p>
      <div className="page-head">
        <div>
          <h1 id="main-heading">{data.matter.title}</h1>
          <p>
            {data.matter.reference_code} · {data.matter.module} · {data.matter.jurisdiction}
            {data.propertyTransaction?.agreed_purchase_price_minor
              ? ` · ${formatMoney(data.propertyTransaction.agreed_purchase_price_minor, data.matter.currency)}`
              : ''}
          </p>
        </div>
        <div className="side" style={{ display: 'flex', gap: '0.375rem', flexWrap: 'wrap' }}>
          {data.matter.is_restricted ? <span className="badge">Restricted</span> : null}
          <StatusBadge status={data.matter.status} />
        </div>
      </div>
      <nav className="tabs" aria-label="Matter sections">
        {tabs.map((t) => (
          <Link
            key={t.id}
            href={`/workspace/matters/${matterId}?tab=${t.id}`}
            aria-current={tab === t.id ? 'page' : undefined}
            replace
            scroll={false}
          >
            {t.label}
            {t.id === 'documents' && pendingAi ? ` (${pendingAi})` : ''}
            {t.id === 'intake' && pendingIntake ? ` (${pendingIntake})` : ''}
          </Link>
        ))}
      </nav>
      {tab === 'overview' ? <OverviewTab {...props} /> : null}
      {tab === 'documents' ? <DocumentsTab {...props} /> : null}
      {tab === 'signatures' ? <SignaturesTab {...props} /> : null}
      {tab === 'diligence' ? <DiligenceTab {...props} /> : null}
      {tab === 'milestones' ? <MilestonesTab {...props} /> : null}
      {tab === 'court' ? <CourtTab {...props} /> : null}
      {tab === 'evidence' ? <EvidenceTab {...props} /> : null}
      {tab === 'completion' ? <CompletionTab {...props} /> : null}
      {tab === 'deadlines' ? <DeadlinesTab {...props} /> : null}
      {tab === 'fees' ? <FeesTab {...props} /> : null}
      {tab === 'money' ? <ClientMoneyTab {...props} /> : null}
      {tab === 'contracts' ? <MatterContractsTab {...props} /> : null}
      {tab === 'cac' ? <CacTab {...props} /> : null}
      {tab === 'updates' ? <UpdatesTab {...props} /> : null}
      {tab === 'compliance' ? <ComplianceTab {...props} /> : null}
      {tab === 'people' ? <PeopleTab {...props} /> : null}
      {tab === 'intake' ? <IntakeTab {...props} /> : null}
      {tab === 'activity' ? <ActivityTab {...props} /> : null}
    </>
  );
}

export default function MatterPage() {
  return (
    <Suspense fallback={<Loading />}>
      <MatterInner />
    </Suspense>
  );
}
