'use client';

import { PartyRoleSchema, VisibilityScopeSchema } from '@legalos/contracts';
import type { StaffMember } from '@/lib/client/hooks';
import type { Row } from '@/lib/client/types';
import { Field, MultiCheck, Options } from '@/components/ui';

export interface Dossier {
  matter: Row;
  propertyTransaction: Row | null;
  parties: Row[];
  ethicalWalls: Row[];
  documents: Row[];
  documentVersions: Row[];
  aiExtractions: Row[];
  dueDiligenceChecklist: Row[];
  milestones: Row[];
  paymentStages: Row[];
  tasks: Row[];
  obligations: Row[];
  timeline: Row[];
  crossModuleLinks: Row[];
  portalIntakeDrops: Row[];
}

export interface TabProps {
  matterId: string;
  dossier: Dossier;
  reload: () => Promise<void>;
  staff: StaffMember[];
}

export function versionLabel(dossier: Dossier, v: Row) {
  const doc = dossier.documents.find((d) => d.id === v.document_id);
  return `${doc?.title ?? 'Document'} · v${v.version_no} · ${v.file_name}`;
}

/** Select of every stored document version, newest first. */
export function VersionSelect({
  dossier,
  value,
  onChange,
  label,
  required,
  hint,
}: {
  dossier: Dossier;
  value: string;
  onChange: (v: string) => void;
  label: string;
  required?: boolean;
  hint?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <select value={value} required={required} onChange={(e) => onChange(e.target.value)}>
        <option value="">{required ? 'Choose a document…' : 'None'}</option>
        {dossier.documentVersions.map((v) => (
          <option key={v.id} value={v.id}>
            {versionLabel(dossier, v)}
          </option>
        ))}
      </select>
    </Field>
  );
}

export const VISIBILITY_LABELS: Record<string, string> = {
  INTERNAL_ONLY: 'Internal only',
  ALL_PORTAL_PARTIES: 'Everyone on the portal',
  SELECTED_PARTY_ROLES: 'Selected party roles',
};

export function VisibilityFields({
  scope,
  roles,
  onScope,
  onRoles,
}: {
  scope: string;
  roles: string[];
  onScope: (v: string) => void;
  onRoles: (v: string[]) => void;
}) {
  return (
    <>
      <Field label="Who can see it">
        <select value={scope} onChange={(e) => onScope(e.target.value)}>
          <Options values={VisibilityScopeSchema.options} labels={VISIBILITY_LABELS} />
        </select>
      </Field>
      {scope === 'SELECTED_PARTY_ROLES' ? (
        <MultiCheck legend="Party roles" options={PartyRoleSchema.options} value={roles} onChange={onRoles} />
      ) : null}
    </>
  );
}

export function StaffSelect({
  staff,
  value,
  onChange,
  label,
  emptyLabel = 'Me',
}: {
  staff: StaffMember[];
  value: string;
  onChange: (v: string) => void;
  label: string;
  emptyLabel?: string;
}) {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{emptyLabel}</option>
        {staff
          .filter((s) => s.is_active)
          .map((s) => (
            <option key={s.id} value={s.id}>
              {s.full_name} ({s.staff_role.replace(/_/g, ' ').toLowerCase()})
            </option>
          ))}
      </select>
    </Field>
  );
}

/** Converts a yyyy-mm-dd date input into an ISO timestamp at 17:00 Lagos time. */
export function dateInputToIso(v: string): string | undefined {
  if (!v) return undefined;
  return new Date(`${v}T17:00:00+01:00`).toISOString();
}
