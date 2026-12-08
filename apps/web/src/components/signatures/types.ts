export type SignatureStatus = 'PENDING' | 'COMPLETED' | 'DECLINED' | 'CANCELLED';

export interface SignerView {
  id: string;
  position: number;
  kind: 'STAFF' | 'CLIENT';
  userId: string;
  name: string;
  email: string;
  status: 'PENDING' | 'SIGNED' | 'DECLINED';
  typedName: string | null;
  drewSignature: boolean;
  method: 'PORTAL_SIGN_IN' | 'STAFF_AUTHENTICATOR' | null;
  actedAt: string | null;
  declineReason: string | null;
}

export interface SignatureRequestView {
  id: string;
  matterId: string;
  documentId: string;
  sourceVersionId: string;
  sourceSha256: string;
  title: string;
  message: string | null;
  sequential: boolean;
  certificateId: string | null;
  status: SignatureStatus;
  signedVersionId: string | null;
  signedSha256: string | null;
  completedAt: string | null;
  closedReason: string | null;
  closedAt: string | null;
  createdAt: string;
  signers: SignerView[];
  mySignerId: string | null;
  myTurn: boolean;
  matterReference?: string;
  matterTitle?: string;
  firmName?: string;
  myStatus?: SignerView['status'];
}

export interface MatterSignatures {
  requests: SignatureRequestView[];
  documents: Array<{ versionId: string; documentId: string; title: string; fileName: string; versionNo: number; sharedWith: 'ALL' | string[] }>;
  staff: Array<{ userId: string; name: string; email: string }>;
  clients: Array<{ partyId: string; name: string; email: string; partyRole: string }>;
  consentText: string;
}

export interface SignedFile {
  fileName: string;
  mimeType: string;
  sha256: string;
  signed: boolean;
  contentBase64: string;
}
