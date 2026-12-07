import type { CacEntityType, CacFilingType, CacPersonRole } from '@legalos/contracts';

export interface CacPerson {
  id: string;
  role: CacPersonRole;
  roleLabel: string;
  fullName: string;
  nationality: string | null;
  address: string | null;
  appointedOn: string;
  ceasedOn: string | null;
  ceaseReason: string | null;
  sharesHeld: number | null;
  shareClass: string | null;
  controlNature: string | null;
  controlPercent: number | null;
}

export interface CacFiling {
  id: string;
  entityId: string;
  filingType: CacFilingType;
  title: string;
  periodYear: number | null;
  basis: string | null;
  dueDate: string;
  status: 'DUE' | 'FILED' | 'NOT_NEEDED';
  overdue: boolean;
  filedOn: string | null;
  cacReference: string | null;
  note: string | null;
  evidence: { versionId: string; title: string } | null;
}

export interface CacEntity {
  id: string;
  matterId: string;
  entityType: CacEntityType;
  name: string;
  registrationNumber: string;
  registeredOn: string;
  registeredAddress: string;
  agmExempt: boolean;
  shareWithClient: boolean;
  status: 'ACTIVE' | 'STRUCK_OFF' | 'WOUND_UP';
}

export interface CacMatterView {
  entities: Array<CacEntity & { people: CacPerson[]; sharesIssued: number; filings: CacFiling[] }>;
  documents: Array<{ versionId: string; title: string }>;
}

export interface CacOverview {
  today: string;
  overdue: number;
  dueIn30: number;
  upcoming: Array<CacFiling & { entityName: string; registrationNumber: string; matterId: string }>;
  entities: Array<
    CacEntity & {
      matterReference: string;
      matterTitle: string;
      nextFiling: { title: string; dueDate: string } | null;
      overdueCount: number;
    }
  >;
}

export interface PortalCac {
  entities: Array<{
    id: string;
    name: string;
    registrationNumber: string;
    entityType: CacEntityType;
    filings: Array<{ title: string; dueDate: string; status: string; filedOn: string | null; overdue: boolean }>;
  }>;
}

/** A date-only value shown as a Lagos calendar date. */
export const day = (iso: string) => `${iso}T12:00:00+01:00`;
export const lagosToday = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
