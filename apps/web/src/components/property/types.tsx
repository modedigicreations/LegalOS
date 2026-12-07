import type { CompletionStepCode, CompletionStepStatus } from '@legalos/contracts';

export interface CompletionStepView {
  code: CompletionStepCode;
  label: string;
  hint: string;
  status: CompletionStepStatus;
  doneOn: string | null;
  reference: string | null;
  note: string | null;
  evidence: { versionId: string; title: string } | null;
  deadline: { dueDate: string; overdue: boolean; basis: string; statutory: boolean } | null;
}

export interface CompletionView {
  matter: { id: string; reference: string; title: string; module: string };
  property: { address: string; state: string } | null;
  settings: { shareWithClient: boolean; targetCompletionDate: string | null; visibleToPartyRoles: string[] };
  current: CompletionStepCode | null;
  progress: { done: number; applicable: number };
  steps: CompletionStepView[];
  documents: Array<{ versionId: string; title: string }>;
}

export interface PipelineRow {
  matterId: string;
  reference: string;
  title: string;
  address: string | null;
  matterStatus: string;
  current: CompletionStepCode | null;
  currentLabel: string;
  progress: { done: number; applicable: number };
  lastStepOn: string | null;
  idleDays: number;
  nextDeadline: { step: CompletionStepCode; label: string; dueDate: string; overdue: boolean; basis: string; statutory: boolean } | null;
  targetCompletionDate: string | null;
}

export interface Pipeline {
  matters: PipelineRow[];
  byStep: Array<{ code: CompletionStepCode; label: string; count: number }>;
  complete: number;
  overdue: number;
  stalled: number;
}

export interface PortalCompletion {
  shared: boolean;
  current?: CompletionStepCode | null;
  progress?: { done: number; applicable: number };
  targetCompletionDate?: string | null;
  steps?: Array<{ code: CompletionStepCode; label: string; status: CompletionStepStatus; doneOn: string | null }>;
}

/** A date-only value shown as a Lagos calendar date. */
export const day = (iso: string) => `${iso}T12:00:00+01:00`;

export function ProgressBar({ done, applicable, label }: { done: number; applicable: number; label: string }) {
  const pct = applicable ? Math.round((done / applicable) * 100) : 0;
  return (
    <div className="progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={applicable} aria-valuenow={done}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}
