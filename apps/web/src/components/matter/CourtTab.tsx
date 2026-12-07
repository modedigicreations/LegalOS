'use client';

import { useEffect, useState } from 'react';
import {
  COURT_LABELS,
  CourtCodeSchema,
  CourtSideSchema,
  HEARING_OUTCOME_LABELS,
  HEARING_PURPOSE_LABELS,
  HearingOutcomeSchema,
  HearingPurposeSchema,
  type CourtCode,
} from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Check, Disclosure, DueLabel, Empty, Field, Notice, Options, StatusBadge, formatDate, humanize, useAction, useApiQuery } from '@/components/ui';
import { StaffSelect, type TabProps } from './common';

export interface CourtRuleView {
  id: string;
  title: string;
  startsFrom: string;
  amount: number;
  defaultAmount: number;
  unit: 'DAYS' | 'MONTHS';
  source: string;
  basis: 'STATUTE' | 'CHECK';
  note?: string;
  confirmed: { by: string; at: string; note: string | null } | null;
}

interface Hearing {
  id: string;
  hearing_date: string;
  hearing_time: string | null;
  purpose: keyof typeof HEARING_PURPOSE_LABELS;
  status: 'SCHEDULED' | 'DONE' | 'VACATED';
  outcome: keyof typeof HEARING_OUTCOME_LABELS | null;
  adjournment_reason: string | null;
  counsel_note: string | null;
  client_summary: string | null;
  share_with_client: boolean;
  appearing_name: string | null;
  recorded_by_name: string | null;
}

interface CourtCase {
  id: string;
  court_code: CourtCode;
  court_name: string;
  division: string | null;
  suit_number: string;
  judge: string | null;
  courtroom: string | null;
  our_side: string;
  other_side: string | null;
  status: 'ACTIVE' | 'CONCLUDED';
  concluded_outcome: string | null;
  rules: CourtRuleView[];
  hearings: Hearing[];
  deadlines: Array<{ id: string; court_rule_id: string; title: string; due_date: string; status: string; start_date: string | null; responsible_name: string | null }>;
}

interface CourtData {
  today: string;
  cases: CourtCase[];
}

const DAY_MS = 86_400_000;
export const fmtDay = (d: string) => formatDate(`${d}T12:00:00+01:00`);
export const unitLabel = (n: number, unit: 'DAYS' | 'MONTHS') => `${n} ${unit === 'DAYS' ? (n === 1 ? 'day' : 'days') : n === 1 ? 'month' : 'months'}`;

export function RuleBasis({ rule }: { rule: CourtRuleView }) {
  if (rule.basis === 'STATUTE') return <span className="badge badge-ok">From statute</span>;
  if (rule.confirmed) return <span className="badge badge-ok">Confirmed by {rule.confirmed.by}</span>;
  return <span className="badge badge-warn">Check before relying</span>;
}

/** Chooses rule deadlines to create and previews each date with the firm's calendar. */
function RuleDeadlinePicker({
  rules,
  defaultStart,
  value,
  onChange,
}: {
  rules: CourtRuleView[];
  defaultStart: string;
  value: Array<{ ruleId: string; startDate: string }>;
  onChange: (v: Array<{ ruleId: string; startDate: string }>) => void;
}) {
  const { api } = useSession();
  const [preview, setPreview] = useState<Record<string, { dueDate: string; vacationWarning: string | null } | string>>({});
  const key = JSON.stringify(value);
  useEffect(() => {
    let live = true;
    void (async () => {
      const next: typeof preview = {};
      for (const v of value) {
        try {
          const r = await api<{ dueDate: string; vacationWarning: string | null }>('court/compute', { body: v });
          next[v.ruleId] = r;
        } catch (err) {
          next[v.ruleId] = err instanceof Error ? err.message : 'Could not work out the date.';
        }
      }
      if (live) setPreview(next);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!rules.length) return null;
  return (
    <fieldset>
      <legend>Deadlines this starts</legend>
      <p className="hint">Each becomes a deadline with reminders for the responsible lawyer.</p>
      <ul className="list">
        {rules.map((r) => {
          const sel = value.find((v) => v.ruleId === r.id);
          const p = preview[r.id];
          return (
            <li key={r.id} style={{ display: 'block' }}>
              <Check
                label={
                  <>
                    {r.title} <span className="meta">({unitLabel(r.amount, r.unit)} from {r.startsFrom.toLowerCase()})</span>
                  </>
                }
                checked={Boolean(sel)}
                onChange={(on) => onChange(on ? [...value, { ruleId: r.id, startDate: defaultStart }] : value.filter((v) => v.ruleId !== r.id))}
              />
              {sel ? (
                <div className="form-grid" style={{ marginBlockStart: '0.5rem' }}>
                  <Field label={`Clock starts (${r.startsFrom.toLowerCase()})`}>
                    <input
                      type="date"
                      required
                      value={sel.startDate}
                      onChange={(e) => onChange(value.map((v) => (v.ruleId === r.id ? { ...v, startDate: e.target.value } : v)))}
                    />
                  </Field>
                  <div className="meta" aria-live="polite">
                    {typeof p === 'string' ? (
                      <span className="error-text">{p}</span>
                    ) : p ? (
                      <>
                        Due <strong>{fmtDay(p.dueDate)}</strong> <RuleBasis rule={r} />
                        {p.vacationWarning ? <div>{p.vacationWarning}</div> : null}
                      </>
                    ) : (
                      'Working out the date…'
                    )}
                    <div>{r.source}</div>
                  </div>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

function RecordOutcome({ matterId, c, h, staff, onDone }: { matterId: string; c: CourtCase; h: Hearing; staff: TabProps['staff']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [outcome, setOutcome] = useState<string>('ADJOURNED');
  const [nextDate, setNextDate] = useState('');
  const [nextTime, setNextTime] = useState('');
  const [nextPurpose, setNextPurpose] = useState<string>(h.purpose);
  const [nextCounsel, setNextCounsel] = useState('');
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [clientSummary, setClientSummary] = useState('');
  const [share, setShare] = useState(h.share_with_client);
  const [deadlines, setDeadlines] = useState<Array<{ ruleId: string; startDate: string }>>([]);
  const needsNext = outcome === 'ADJOURNED' || outcome === 'COURT_DID_NOT_SIT';
  const concludes = outcome === 'JUDGMENT_DELIVERED' || outcome === 'STRUCK_OUT' || outcome === 'SETTLED';
  const allowsNext = !concludes;
  // Offer the rules that fit what happened: appeal periods after a decision,
  // pleading and address deadlines otherwise.
  const visibleRules = c.rules.filter((r) => {
    const appeal = r.id.startsWith('APPEAL_');
    if (outcome === 'RULING_DELIVERED') return !appeal || r.id.endsWith('_INTERLOCUTORY');
    if (concludes) return appeal && r.id.endsWith('_FINAL');
    return !appeal;
  });
  return (
    <form
      aria-label={`What happened on ${fmtDay(h.hearing_date)}`}
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const res = await api<{ deadlines: unknown[]; nextHearingId: string | null }>(`matters/${matterId}/court/hearings/${h.id}/outcome`, {
            body: {
              outcome,
              adjournmentReason: reason || undefined,
              counselNote: note || undefined,
              clientSummary: clientSummary || undefined,
              shareWithClient: share,
              nextHearing:
                allowsNext && nextDate
                  ? { date: nextDate, time: nextTime || undefined, purpose: nextPurpose, appearingUserId: nextCounsel || undefined }
                  : undefined,
              deadlines,
            },
          });
          await onDone();
          const parts = ['Saved.'];
          if (res.nextHearingId) parts.push(`Next date ${fmtDay(nextDate)} is in the diary.`);
          if (res.deadlines.length) parts.push(`${res.deadlines.length} deadline${res.deadlines.length === 1 ? '' : 's'} added.`);
          if (share) parts.push('The client can see the update.');
          return parts.join(' ');
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="What happened">
          <select
            value={outcome}
            onChange={(e) => {
              setOutcome(e.target.value);
              setDeadlines([]);
            }}
          >
            <Options values={HearingOutcomeSchema.options} labels={HEARING_OUTCOME_LABELS} />
          </select>
        </Field>
        {allowsNext ? (
          <Field label={needsNext ? 'Adjourned to' : 'Next date (if any)'}>
            <input type="date" required={needsNext} min={h.hearing_date} value={nextDate} onChange={(e) => setNextDate(e.target.value)} />
          </Field>
        ) : null}
        {allowsNext && nextDate ? (
          <>
            <Field label="Time (optional)">
              <input type="time" value={nextTime} onChange={(e) => setNextTime(e.target.value)} />
            </Field>
            <Field label="Next date is for">
              <select value={nextPurpose} onChange={(e) => setNextPurpose(e.target.value)}>
                <Options values={HearingPurposeSchema.options} labels={HEARING_PURPOSE_LABELS} />
              </select>
            </Field>
            <StaffSelect staff={staff} value={nextCounsel} onChange={setNextCounsel} label="Appearing next time" emptyLabel="Same counsel" />
          </>
        ) : null}
        {needsNext ? (
          <Field label="Why it was adjourned" hint="internal">
            <input maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Defence filed late; parties to regularise" />
          </Field>
        ) : null}
        <Field label="Note for the team" hint="internal, never shown to the client" className="span-2">
          <textarea maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <RuleDeadlinePicker rules={visibleRules} defaultStart={h.hearing_date} value={deadlines} onChange={setDeadlines} />
      <Check label="Tell the client in their portal" checked={share} onChange={setShare} />
      {share ? (
        <Field label="Message for the client (optional)" hint="Leave blank for a plain summary of the date and next step.">
          <input maxLength={500} value={clientSummary} onChange={(e) => setClientSummary(e.target.value)} />
        </Field>
      ) : null}
      <button className="btn" disabled={action.busy}>
        {action.busy ? 'Saving…' : 'Save what happened'}
      </button>
    </form>
  );
}

function ScheduleDate({ matterId, c, staff, onDone }: { matterId: string; c: CourtCase; staff: TabProps['staff']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [purpose, setPurpose] = useState('MENTION');
  const [counsel, setCounsel] = useState('');
  const [share, setShare] = useState(true);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/court/cases/${c.id}/hearings`, {
            body: { date, time: time || undefined, purpose, appearingUserId: counsel || undefined, shareWithClient: share },
          });
          await onDone();
          return `Court date ${fmtDay(date)} added.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Date">
          <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Time (optional)">
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </Field>
        <Field label="For">
          <select value={purpose} onChange={(e) => setPurpose(e.target.value)}>
            <Options values={HearingPurposeSchema.options} labels={HEARING_PURPOSE_LABELS} />
          </select>
        </Field>
        <StaffSelect staff={staff} value={counsel} onChange={setCounsel} label="Appearing" />
      </div>
      <Check label="Show this date to the client" checked={share} onChange={setShare} />
      <button className="btn btn-small" disabled={action.busy}>
        Add court date
      </button>
    </form>
  );
}

function Vacate({ matterId, h, onDone }: { matterId: string; h: Hearing; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [reason, setReason] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/court/hearings/${h.id}/vacate`, { body: { reason } });
          await onDone();
          return 'Date vacated.';
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Reason">
        <input required minLength={5} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <button className="btn btn-secondary btn-small" disabled={action.busy}>
        Vacate this date
      </button>
    </form>
  );
}

function AddCase({ matterId, staff, onDone }: { matterId: string; staff: TabProps['staff']; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [court, setCourt] = useState<CourtCode>('LAGOS_HC');
  const [courtName, setCourtName] = useState(COURT_LABELS.LAGOS_HC);
  const [division, setDivision] = useState('');
  const [suit, setSuit] = useState('');
  const [judge, setJudge] = useState('');
  const [room, setRoom] = useState('');
  const [side, setSide] = useState('CLAIMANT');
  const [other, setOther] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [purpose, setPurpose] = useState('MENTION');
  const [counsel, setCounsel] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`matters/${matterId}/court/cases`, {
            body: {
              court,
              courtName,
              division: division || undefined,
              suitNumber: suit,
              judge: judge || undefined,
              courtroom: room || undefined,
              ourSide: side,
              otherSide: other || undefined,
              firstHearing: date ? { date, time: time || undefined, purpose, appearingUserId: counsel || undefined } : undefined,
            },
          });
          await onDone();
          return `Case ${suit} added to the court diary.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Court">
          <select
            value={court}
            onChange={(e) => {
              const v = e.target.value as CourtCode;
              setCourt(v);
              setCourtName(COURT_LABELS[v]);
            }}
          >
            <Options values={CourtCodeSchema.options} labels={COURT_LABELS} />
          </select>
        </Field>
        <Field label="Court name as on the process">
          <input required minLength={3} maxLength={200} value={courtName} onChange={(e) => setCourtName(e.target.value)} />
        </Field>
        <Field label="Division (optional)">
          <input maxLength={120} value={division} onChange={(e) => setDivision(e.target.value)} placeholder="Ikeja" />
        </Field>
        <Field label="Suit number">
          <input required minLength={2} maxLength={80} value={suit} onChange={(e) => setSuit(e.target.value)} placeholder="ID/1234/2026" />
        </Field>
        <Field label="Judge (optional)">
          <input maxLength={160} value={judge} onChange={(e) => setJudge(e.target.value)} />
        </Field>
        <Field label="Courtroom (optional)">
          <input maxLength={80} value={room} onChange={(e) => setRoom(e.target.value)} />
        </Field>
        <Field label="We act for the">
          <select value={side} onChange={(e) => setSide(e.target.value)}>
            <Options values={CourtSideSchema.options} />
          </select>
        </Field>
        <Field label="Other side (optional)">
          <input maxLength={300} value={other} onChange={(e) => setOther(e.target.value)} />
        </Field>
        <Field label="First court date (optional)">
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        {date ? (
          <>
            <Field label="Time (optional)">
              <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
            <Field label="For">
              <select value={purpose} onChange={(e) => setPurpose(e.target.value)}>
                <Options values={HearingPurposeSchema.options} labels={HEARING_PURPOSE_LABELS} />
              </select>
            </Field>
            <StaffSelect staff={staff} value={counsel} onChange={setCounsel} label="Appearing" />
          </>
        ) : null}
      </div>
      <button className="btn" disabled={action.busy}>
        Add case
      </button>
    </form>
  );
}

function hearingLine(h: Hearing) {
  return `${fmtDay(h.hearing_date)}${h.hearing_time ? ` at ${h.hearing_time}` : ''} · ${HEARING_PURPOSE_LABELS[h.purpose]}`;
}

function CaseCard({ matterId, c, today, staff, onDone }: { matterId: string; c: CourtCase; today: string; staff: TabProps['staff']; onDone: () => Promise<void> }) {
  const can = useCan();
  const canWrite = can('matter:update') && can('obligation:manage');
  const open = c.hearings.find((h) => h.status === 'SCHEDULED');
  const past = c.hearings.filter((h) => h.status !== 'SCHEDULED');
  const daysTo = open ? Math.round((Date.parse(`${open.hearing_date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / DAY_MS) : null;
  return (
    <section className="card" aria-labelledby={`case-${c.id}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
        <div>
          <h2 id={`case-${c.id}`}>{c.suit_number}</h2>
          <p className="meta">
            {c.court_name}
            {c.division ? `, ${c.division}` : ''}
            {c.courtroom ? ` · ${c.courtroom}` : ''}
            {c.judge ? ` · ${c.judge}` : ''}
          </p>
          <p className="meta">
            We act for the {humanize(c.our_side).toLowerCase()}
            {c.other_side ? ` · against ${c.other_side}` : ''}
          </p>
        </div>
        <div>{c.status === 'CONCLUDED' ? <span className="badge">{humanize(c.concluded_outcome ?? 'Concluded')}</span> : <StatusBadge status="ACTIVE" />}</div>
      </div>

      {open ? (
        <div className={`next-date ${daysTo !== null && daysTo <= 0 ? 'next-date-due' : ''}`} data-testid="next-court-date">
          <div className="title">Next date: {hearingLine(open)}</div>
          <div className="meta">
            {open.appearing_name ? `Appearing: ${open.appearing_name}` : 'No one assigned to appear'}
            {daysTo !== null ? (daysTo === 0 ? ' · today' : daysTo > 0 ? ` · in ${daysTo} day${daysTo === 1 ? '' : 's'}` : ` · ${-daysTo} day${daysTo === -1 ? '' : 's'} ago, outcome not recorded`) : ''}
          </div>
          {canWrite && open.hearing_date <= today ? (
            <Disclosure summary="Record what happened" open>
              <RecordOutcome matterId={matterId} c={c} h={open} staff={staff} onDone={onDone} />
            </Disclosure>
          ) : null}
          {canWrite ? (
            <Disclosure summary="Vacate this date">
              <Vacate matterId={matterId} h={open} onDone={onDone} />
            </Disclosure>
          ) : null}
        </div>
      ) : c.status === 'ACTIVE' ? (
        <>
          <Notice tone="warn">No next date in the diary for this case.</Notice>
          {canWrite ? (
            <Disclosure summary="Add the next court date">
              <ScheduleDate matterId={matterId} c={c} staff={staff} onDone={onDone} />
            </Disclosure>
          ) : null}
        </>
      ) : null}

      {c.deadlines.length ? (
        <>
          <h3>Rule deadlines</h3>
          <ul className="list">
            {c.deadlines.map((d) => (
              <li key={d.id}>
                <div className="main">
                  <div className="title">{d.title}</div>
                  <div className="meta">
                    Due {formatDate(d.due_date)}
                    {d.responsible_name ? ` · ${d.responsible_name}` : ''}
                  </div>
                </div>
                <DueLabel days={Math.ceil((Date.parse(d.due_date) - Date.now()) / DAY_MS)} status={d.status} />
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {past.length ? (
        <>
          <h3>History</h3>
          <ol className="list court-history">
            {past.map((h) => (
              <li key={h.id} style={{ display: 'block' }}>
                <div className="title">
                  {hearingLine(h)} · {h.status === 'VACATED' ? 'Vacated' : HEARING_OUTCOME_LABELS[h.outcome!]}
                </div>
                <div className="meta">
                  {h.adjournment_reason ? `Reason: ${h.adjournment_reason}. ` : ''}
                  {h.counsel_note ? `Note: ${h.counsel_note} ` : ''}
                  {h.recorded_by_name ? `Recorded by ${h.recorded_by_name}.` : ''}
                  {h.share_with_client ? '' : ' Not shown to the client.'}
                </div>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}

export function CourtTab({ matterId, staff, reload }: TabProps) {
  const can = useCan();
  const { data, error, loading, reload: reloadCourt } = useApiQuery<CourtData>(`matters/${matterId}/court`);
  const refresh = async () => {
    await Promise.all([reloadCourt(), reload()]);
  };
  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <p className="meta">Loading the court diary…</p> : null}
      {data && data.cases.length === 0 ? (
        <div className="card">
          <Empty>No court case on this matter yet. Add the suit to put its dates and deadlines in the diary.</Empty>
        </div>
      ) : null}
      {data?.cases.map((c) => <CaseCard key={c.id} matterId={matterId} c={c} today={data.today} staff={staff} onDone={refresh} />)}
      {can('matter:update') && can('obligation:manage') ? (
        <Disclosure summary={data?.cases.length ? 'Add another case (e.g. an appeal)' : 'Add a court case'} open={data?.cases.length === 0}>
          <AddCase matterId={matterId} staff={staff} onDone={refresh} />
        </Disclosure>
      ) : null}
    </>
  );
}
