'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useParams } from 'next/navigation';
import { useSession } from '@/lib/client/session';
import type { Row } from '@/lib/client/types';
import { PortalFeeNotes } from '@/components/feenotes/PortalFeeNotes';
import { PortalCompletion } from '@/components/property/PortalCompletion';
import { PortalCac } from '@/components/cac/PortalCac';
import { PortalUpdates } from '@/components/updates/PortalUpdates';
import {
  ALLOWED_UPLOAD_TYPES,
  ActionStatus,
  Disclosure,
  Empty,
  Field,
  Loading,
  Notice,
  StatusBadge,
  fileToBase64,
  formatDate,
  formatMoney,
  guessMimeType,
  humanize,
  saveBase64File,
  useAction,
  useApiQuery,
} from '@/components/ui';

interface PortalView {
  workspaceName: string;
  myPartyRoles: string[];
  canSubmitQuarantinedIntake: boolean;
  matter: Row;
  propertyTransaction: Row | null;
  dueDiligenceChecklist: Row[];
  milestones: Row[];
  paymentStages: Row[];
  sharedDocuments: Row[];
  timeline: Row[];
  myIntakeSubmissions: Row[];
  courtDates?: Row[];
  clientMoney?: {
    held: Array<{ currency: string; balanceMinor: number }>;
    entries: Array<{
      id: string;
      entryDate: string;
      entryType: string;
      direction: 'IN' | 'OUT';
      amountMinor: number;
      currency: string;
      counterparty: string;
      purpose: string;
      balanceAfterMinor: number;
    }>;
  };
}

const MONEY_WORDS: Record<string, string> = {
  RECEIPT: 'Received from',
  PAYMENT: 'Paid to',
  TRANSFER_TO_OFFICE: 'Our billed fees',
  REFUND: 'Refunded to',
  REVERSAL: 'Correction',
};

function MoneyHeld({ money }: { money: NonNullable<PortalView['clientMoney']> }) {
  return (
    <section className="card" aria-labelledby="money-h">
      <h2 id="money-h">Money held for you</h2>
      <div className="next-date" data-testid="portal-money-held">
        {money.held.map((h) => (
          <div key={h.currency} className="money-total">
            {formatMoney(h.balanceMinor, h.currency)}
          </div>
        ))}
        <div className="meta">Held in the firm&apos;s client account, separate from the firm&apos;s own money.</div>
      </div>
      <ul className="list">
        {money.entries.slice(0, 50).map((e) => (
          <li key={e.id}>
            <div className="main">
              <div className="title">
                <span className={e.direction === 'IN' ? 'money-in' : 'money-out'}>
                  {e.direction === 'IN' ? '+' : '−'}
                  {formatMoney(e.amountMinor, e.currency)}
                </span>{' '}
                · {MONEY_WORDS[e.entryType] ?? 'Movement'}
                {e.entryType === 'TRANSFER_TO_OFFICE' || e.entryType === 'REVERSAL' ? '' : ` ${e.counterparty}`}
              </div>
              <div className="meta">
                {courtDay(e.entryDate)} · {e.purpose} · balance {formatMoney(e.balanceAfterMinor, e.currency)}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

const PURPOSE_WORDS: Record<string, string> = {
  MENTION: 'mention',
  PRE_TRIAL: 'pre-trial conference',
  MOTION: 'a motion',
  HEARING: 'hearing',
  TRIAL: 'trial',
  CONTINUATION: 'continuation of trial',
  ADOPTION: 'adoption of final addresses',
  RULING: 'ruling',
  JUDGMENT: 'judgment',
  REPORT: 'report of settlement',
  OTHER: 'court business',
};
const courtDay = (d: string) => formatDate(`${d}T12:00:00+01:00`);

function CourtDates({ dates }: { dates: Row[] }) {
  const next = dates.find((d) => d.status === 'SCHEDULED');
  const past = dates.filter((d) => d.status === 'DONE');
  return (
    <section className="card" aria-labelledby="court-h">
      <h2 id="court-h">Court dates</h2>
      {next ? (
        <div className="next-date" data-testid="portal-next-court-date">
          <div className="title">
            Next: {courtDay(next.hearing_date)}
            {next.hearing_time ? ` at ${next.hearing_time}` : ''}, for {PURPOSE_WORDS[next.purpose] ?? 'court business'}
          </div>
          <div className="meta">
            {next.suit_number} · {next.court_name}
            {next.division ? `, ${next.division}` : ''}
            {next.courtroom ? ` · ${next.courtroom}` : ''}
          </div>
        </div>
      ) : (
        <p className="meta">No upcoming court date.</p>
      )}
      {past.length ? (
        <ul className="list">
          {past.slice(0, 10).map((d) => (
            <li key={d.id}>
              <div className="main">
                <div>{courtDay(d.hearing_date)} · {humanize(d.outcome)}</div>
                {d.client_summary ? <div className="meta">{d.client_summary}</div> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const PURPOSES = {
  PAYMENT_RECEIPT: 'Proof of payment',
  KYC_DOCUMENT: 'ID / KYC document',
  SURVEY_PLAN_SUBMISSION: 'Survey plan',
  OTHER: 'Something else',
} as const;

function UploadForm({ matterId, stages, onDone }: { matterId: string; stages: Row[]; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [purpose, setPurpose] = useState<keyof typeof PURPOSES>('PAYMENT_RECEIPT');
  const [stage, setStage] = useState('');
  const [notes, setNotes] = useState('');
  const [k, setK] = useState(0);
  const action = useAction();
  const payable = stages.filter((s) => s.unlockedForPayment && s.status !== 'LAWYER_VERIFIED');
  return (
    <form
      key={k}
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (!file) throw new Error('Choose a file.');
          if (file.size > 20 * 1024 * 1024) throw new Error('Files must be 20 MB or smaller.');
          await api(`portal/matters/${matterId}/intake-drops`, {
            body: {
              title: title || file.name,
              fileName: file.name,
              mimeType: guessMimeType(file),
              purpose,
              linkedPaymentStageId: purpose === 'PAYMENT_RECEIPT' && stage ? stage : undefined,
              contentBase64: await fileToBase64(file),
              notes: notes || undefined,
            },
          });
          setFile(null);
          setTitle('');
          setNotes('');
          setK((x) => x + 1);
          await onDone();
          return 'Sent. Your lawyer will review it before it is added to the file.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="What is it">
        <select value={purpose} onChange={(e) => setPurpose(e.target.value as keyof typeof PURPOSES)}>
          {Object.entries(PURPOSES).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </Field>
      {purpose === 'PAYMENT_RECEIPT' && payable.length ? (
        <Field label="For payment">
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            <option value="">Not sure</option>
            {payable.map((s) => (
              <option key={s.id} value={s.id}>
                {s.stageName} — {formatMoney(s.amountMinor, s.currency)}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <Field label="File" hint="PDF, Word, text, PNG or JPEG, up to 20 MB">
        <input type="file" required accept={ALLOWED_UPLOAD_TYPES} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <Field label="Title">
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={file?.name ?? ''} />
      </Field>
      <Field label="Message for your lawyer">
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
      </Field>
      <button className="btn" disabled={action.busy}>
        {action.busy ? 'Sending…' : 'Send securely'}
      </button>
    </form>
  );
}

export default function PortalMatter() {
  const { matterId } = useParams<{ matterId: string }>();
  const { api } = useSession();
  const { data, error, loading, reload } = useApiQuery<PortalView>(`portal/matters/${matterId}`);
  const download = useAction();

  if (error && !data) {
    return (
      <>
        <p className="crumbs">
          <Link href="/portal">← Your matters</Link>
        </p>
        <Notice tone="error">{error}</Notice>
      </>
    );
  }
  if (loading && !data) return <Loading />;
  if (!data) return null;
  const msDone = data.milestones.filter((m) => m.status === 'VERIFIED').length;

  return (
    <>
      <p className="crumbs">
        <Link href="/portal">← Your matters</Link>
      </p>
      <div className="page-head">
        <div>
          <h1 id="main-heading">{data.matter.title}</h1>
          <p>
            {data.workspaceName} · {data.matter.reference_code} · you are {data.myPartyRoles.map(humanize).join(', ')}
          </p>
        </div>
        <StatusBadge status={data.matter.status} />
      </div>

      <PortalUpdates matterId={matterId} />
      {data.courtDates?.length ? <CourtDates dates={data.courtDates} /> : null}
      <PortalCompletion matterId={matterId} />
      <PortalCac matterId={matterId} />
      <PortalFeeNotes matterId={matterId} canUpload={data.canSubmitQuarantinedIntake} />
      {data.clientMoney?.entries.length ? <MoneyHeld money={data.clientMoney} /> : null}

      {data.milestones.length ? (
        <section className="card">
          <h2>
            Progress — {msDone} of {data.milestones.length} steps done
          </h2>
          <ul className="list">
            {data.milestones.map((m) => (
              <li key={m.id}>
                <div className="main">
                  <div className="title">
                    {m.sequence_order}. {m.title}
                  </div>
                  <div className="meta">
                    {m.verified_at ? `Done ${formatDate(m.verified_at)}` : m.due_date ? `Target ${formatDate(m.due_date)}` : ''}
                  </div>
                </div>
                <StatusBadge status={m.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {data.paymentStages.length ? (
        <section className="card">
          <h2>Payments</h2>
          <Notice tone="warn">
            Only pay into an account shown here once a payment is marked ready. If anyone sends you different bank
            details by email or phone, call your lawyer before paying.
          </Notice>
          <ul className="list">
            {data.paymentStages.map((s) => (
              <li key={s.id}>
                <div className="main">
                  <div className="title">
                    {s.stageName} — {formatMoney(s.amountMinor, s.currency)}
                  </div>
                  <div className="meta">To {s.beneficiaryLabel}</div>
                  {s.escrowInstructions ? <div className="mono">{s.escrowInstructions}</div> : null}
                  {!s.unlockedForPayment ? <div className="meta">Not payable yet — earlier steps must be completed first.</div> : null}
                </div>
                <StatusBadge status={s.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="card">
        <h2>Documents shared with you</h2>
        <ActionStatus error={download.error} message={null} />
        {data.sharedDocuments.length === 0 ? <Empty>Nothing shared yet.</Empty> : null}
        <ul className="list">
          {data.sharedDocuments.map((d) => (
            <li key={d.id}>
              <div className="main">
                <div className="title">{d.title}</div>
                <div className="meta">
                  {humanize(d.category)} · v{d.current_version_no} · {formatDate(d.updated_at)}
                </div>
              </div>
              <button
                className="btn btn-secondary btn-small"
                disabled={download.busy || !d.latest_version_id}
                onClick={() =>
                  void download.run(async () => {
                    const f = await api<{ fileName: string; mimeType: string; contentBase64: string }>(
                      `portal/matters/${matterId}/documents/${d.id}/download`,
                    );
                    saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                  })
                }
              >
                Download
              </button>
            </li>
          ))}
        </ul>
      </section>

      {data.canSubmitQuarantinedIntake ? (
        <Disclosure summary="Send a document to your lawyer">
          <UploadForm matterId={matterId} stages={data.paymentStages} onDone={reload} />
        </Disclosure>
      ) : null}

      {data.myIntakeSubmissions.length ? (
        <section className="card">
          <h2>What you&apos;ve sent</h2>
          <ul className="list">
            {data.myIntakeSubmissions.map((d) => (
              <li key={d.id}>
                <div className="main">
                  <div className="title">{d.title}</div>
                  <div className="meta">
                    {PURPOSES[d.purpose as keyof typeof PURPOSES] ?? humanize(d.purpose)} · {formatDate(d.created_at, true)}
                  </div>
                </div>
                <StatusBadge status={d.status} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {data.dueDiligenceChecklist.length ? (
        <Disclosure summary={`Checks on the property (${data.dueDiligenceChecklist.length})`}>
          <ul className="list">
            {data.dueDiligenceChecklist.map((i) => (
              <li key={i.id}>
                <div className="main">
                  <div className="title">{i.title}</div>
                  {i.findings_summary ? <div className="meta">{i.findings_summary}</div> : null}
                </div>
                <StatusBadge status={i.status} />
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}

      {data.timeline.length ? (
        <section className="card">
          <h2>Updates</h2>
          <ul className="list">
            {data.timeline.map((t) => (
              <li key={t.id}>
                <div className="main">
                  <div>{t.summary}</div>
                  <div className="meta">{formatDate(t.occurred_at, true)}</div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
