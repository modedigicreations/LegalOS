export interface EvidenceDoc {
  versionId: string;
  documentId: string;
  title: string;
  fileName: string;
  mimeType: string;
  versionNo: number;
  sha256: string;
  preservedOn: string;
}

export interface CertificateView {
  id: string;
  matterId: string;
  courtCaseId: string | null;
  status: 'DRAFT' | 'FINAL' | 'WITHDRAWN';
  inputs: { signatoryName: string; signatoryPosition: string; place: string };
  documents: EvidenceDoc[];
  dated: string | null;
  text: string;
  sha256: string | null;
  finalizedAt: string | null;
  signedCopyVersionId: string | null;
  withdrawnReason: string | null;
  createdAt: string;
}

export interface BundleSummary {
  id: string;
  title: string;
  courtName: string | null;
  suitNumber: string | null;
  parties: string | null;
  filedBy: string | null;
  exhibitPrefix: string;
  status: 'DRAFT' | 'FINAL';
  outputVersionId: string | null;
  outputSha256: string | null;
  totalPages: number | null;
  manifestSha256: string | null;
  finalizedAt: string | null;
  createdAt: string;
  items?: number;
}

export interface EvidenceOverview {
  certificates: CertificateView[];
  bundles: BundleSummary[];
  documents: EvidenceDoc[];
  courtCases: Array<{ id: string; courtName: string; suitNumber: string; ourSide: string; otherSide: string | null }>;
  bundleMimeTypes: string[];
}

export interface BundleDetail {
  bundle: BundleSummary;
  items: Array<{
    id: string;
    position: number;
    label: string;
    description: string;
    documentDate: string | null;
    certificateId: string | null;
    pageFrom: number | null;
    pageTo: number | null;
    document: EvidenceDoc;
    canBundle: boolean;
  }>;
}

export const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

export interface FirmEvidenceOverview {
  certificates: Array<{
    id: string;
    matterId: string;
    matterReference: string;
    matterTitle: string;
    status: 'DRAFT' | 'FINAL' | 'WITHDRAWN';
    signatoryName: string | null;
    documentCount: number;
    dated: string | null;
    signedCopyStored: boolean;
    finalizedAt: string | null;
    createdAt: string;
  }>;
  bundles: Array<{
    id: string;
    matterId: string;
    matterReference: string;
    matterTitle: string;
    title: string;
    courtName: string | null;
    suitNumber: string | null;
    status: 'DRAFT' | 'FINAL';
    totalPages: number | null;
    items: number;
    finalizedAt: string | null;
    createdAt: string;
  }>;
}
