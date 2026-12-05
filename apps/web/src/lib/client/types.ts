/** API rows are passed through from Postgres in snake_case; these cover what the UI reads. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export interface ObligationItem {
  id: string;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  module: string;
  title: string;
  obligationType: string;
  dueDate: string;
  daysRemaining: number;
  status: string;
  responsibleUserId: string | null;
  responsibleName: string | null;
  reminderChannels: string[];
  fromAiExtraction: boolean;
}

export interface ContractItem {
  id: string;
  matterId: string;
  matterReference: string | null;
  title: string;
  contractType: string;
  counterpartyName: string;
  status: string;
  templateId: string | null;
  documentId: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  daysToExpiry: number | null;
  autoRenews: boolean;
  renewalTermMonths: number | null;
  noticePeriodDays: number | null;
  noticeDeadline: string | null;
  renewalCount: number;
  contractValueMinor: number | null;
  currency: string;
  governingLaw: string | null;
  keyTermsStatus: string | null;
  proposedKeyTerms: Row | null;
  verifiedKeyTerms: Row | null;
  statusNote: string | null;
  nextDeadline?: string | null;
}

export interface ContractsResponse {
  summary: {
    total: number;
    active: number;
    expiringIn90Days: number;
    autoRenewing: number;
    awaitingKeyTermReview: number;
  };
  contracts: ContractItem[];
}
