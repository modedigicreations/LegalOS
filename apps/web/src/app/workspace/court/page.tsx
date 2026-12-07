'use client';

import Link from 'next/link';
import { useState } from 'react';
import { HEARING_OUTCOME_LABELS, HEARING_PURPOSE_LABELS, addCalendarDays } from '@legalos/contracts';
import { Check, Empty, Field, Loading, Notice, useApiQuery } from '@/components/ui';
import { fmtDay } from '@/components/matter/CourtTab';

interface DiaryRow {
  id: string;
  matter_id: string;
  hearing_date: string;
  hearing_time: string | null;
  purpose: keyof typeof HEARING_PURPOSE_LABELS;
  status: 'SCHEDULED' | 'DONE' | 'VACATED';
  outcome: keyof typeof HEARING_OUTCOME_LABELS | null;
  appearing_name: string | null;
  suit_number: string;
  court_name: string;
  division: string | null;
  judge: string | null;
  courtroom: string | null;
  matter_reference: string;
  matter_title: string;
}

interface CauseList {
  today: string;
  from: string;
  to: string;
  hearings: DiaryRow[];
  outcomeMissing: DiaryRow[];
}

/** Today's date in Lagos (UTC+1, no daylight saving). */
const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

function dayHeading(date: string, today: string) {
  if (date === today) return `Today · ${fmtDay(date)}`;
  if (date === addCalendarDays(today, 1)) return `Tomorrow · ${fmtDay(date)}`;
  const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  return `${weekday} · ${fmtDay(date)}`;
}

function Row({ h, missing }: { h: DiaryRow; missing?: boolean }) {
  return (
    <li>
      <Link className="main row-link" href={`/workspace/matters/${h.matter_id}?tab=court`}>
        <div className="title">
          {h.hearing_time ? `${h.hearing_time} · ` : ''}
          {h.suit_number} · {HEARING_PURPOSE_LABELS[h.purpose]}
        </div>
        <div className="meta">
          {h.court_name}
          {h.division ? `, ${h.division}` : ''}
          {h.courtroom ? ` · ${h.courtroom}` : ''}
          {h.judge ? ` · ${h.judge}` : ''}
        </div>
        <div className="meta">
          {h.matter_reference} · {h.matter_title} · {h.appearing_name ? `Appearing: ${h.appearing_name}` : 'No one assigned'}
        </div>
      </Link>
      <div className="side">
        {missing ? (
          <span className="badge badge-danger">Record outcome</span>
        ) : h.status === 'DONE' && h.outcome ? (
          <span className="badge">{HEARING_OUTCOME_LABELS[h.outcome]}</span>
        ) : null}
      </div>
    </li>
  );
}

export default function CourtDiaryPage() {
  const [mine, setMine] = useState(false);
  const [span, setSpan] = useState('13');
  const [from, setFrom] = useState(lagosToday);
  const { data: list, error, loading } = useApiQuery<CauseList>('court/cause-list', {
    mine: mine ? 'true' : undefined,
    from,
    to: addCalendarDays(from, Number(span)),
  });

  const byDay = new Map<string, DiaryRow[]>();
  for (const h of list?.hearings ?? []) byDay.set(h.hearing_date, [...(byDay.get(h.hearing_date) ?? []), h]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Court diary</h1>
          <p>Who is in which court, and dates still waiting for an outcome.</p>
        </div>
        <div className="side">
          <Link className="btn btn-secondary btn-small" href="/workspace/court/rules">
            Rules, calculator &amp; holidays
          </Link>
        </div>
      </div>
      <div className="card">
        <div className="form-grid">
          <Field label="From">
            <input type="date" required value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
          </Field>
          <Field label="Show">
            <select value={span} onChange={(e) => setSpan(e.target.value)}>
              <option value="0">One day</option>
              <option value="6">A week</option>
              <option value="13">Two weeks</option>
              <option value="30">A month</option>
            </select>
          </Field>
        </div>
        <Check label="Only dates I'm appearing at" checked={mine} onChange={setMine} />
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !list ? <Loading /> : null}

      {list?.outcomeMissing.length ? (
        <section className="card card-warn" aria-labelledby="missing-h">
          <h2 id="missing-h">Outcome not recorded ({list.outcomeMissing.length})</h2>
          <p className="hint">These dates have passed. Record what happened so the next date and deadlines are set.</p>
          <ul className="list">
            {list.outcomeMissing.map((h) => (
              <Row key={h.id} h={h} missing />
            ))}
          </ul>
        </section>
      ) : null}

      {list && list.hearings.length === 0 ? (
        <div className="card">
          <Empty>No court dates in this period.</Empty>
        </div>
      ) : null}
      {[...byDay.entries()].map(([day, rows]) => (
        <section key={day} className="card" aria-labelledby={`d-${day}`}>
          <h2 id={`d-${day}`}>{dayHeading(day, list!.today)}</h2>
          <ul className="list">
            {rows.map((h) => (
              <Row key={h.id} h={h} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
