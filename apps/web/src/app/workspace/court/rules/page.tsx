'use client';

import Link from 'next/link';
import { useState } from 'react';
import { COURT_LABELS, type CourtCode } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { useCan } from '@/lib/client/hooks';
import { ActionStatus, Disclosure, Empty, Field, Loading, Notice, useAction, useApiQuery } from '@/components/ui';
import { RuleBasis, fmtDay, unitLabel, type CourtRuleView } from '@/components/matter/CourtTab';

interface RulesData {
  rules: Array<CourtRuleView & { courts: CourtCode[] }>;
  publicHolidays: Array<{ date: string; name: string }>;
  firmDays: Array<{ id: string; day: string; name: string; kind: 'HOLIDAY' | 'VACATION' }>;
}

interface Computation {
  dueDate: string;
  explanation: string[];
  vacationWarning: string | null;
  amount: number;
  unit: 'DAYS' | 'MONTHS';
  rule: (CourtRuleView & { courts: CourtCode[] }) | null;
}

const lagosToday = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);

function Calculator({ rules }: { rules: RulesData['rules'] }) {
  const { api } = useSession();
  const action = useAction();
  const [ruleId, setRuleId] = useState('');
  const [start, setStart] = useState(lagosToday);
  const [amount, setAmount] = useState('14');
  const [unit, setUnit] = useState<'DAYS' | 'MONTHS'>('DAYS');
  const [result, setResult] = useState<Computation | null>(null);
  return (
    <section className="card" aria-labelledby="calc-h">
      <h2 id="calc-h">Deadline calculator</h2>
      <p className="hint">
        The start day isn&apos;t counted. For periods of 6 days or less, weekends and public holidays aren&apos;t counted. If
        the last day falls on a weekend or holiday, it moves to the next working day.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            setResult(
              await api<Computation>('court/compute', {
                body: ruleId ? { ruleId, startDate: start } : { startDate: start, amount: Number(amount), unit },
              }),
            );
          });
        }}
      >
        <ActionStatus error={action.error} message={null} />
        <div className="form-grid">
          <Field label="Rule">
            <select value={ruleId} onChange={(e) => setRuleId(e.target.value)}>
              <option value="">My own period</option>
              {rules.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.title} ({unitLabel(r.amount, r.unit)})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Clock starts on">
            <input type="date" required value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          {!ruleId ? (
            <>
              <Field label="Period">
                <input type="number" min={1} max={3650} required value={amount} onChange={(e) => setAmount(e.target.value)} />
              </Field>
              <Field label="Unit">
                <select value={unit} onChange={(e) => setUnit(e.target.value as 'DAYS' | 'MONTHS')}>
                  <option value="DAYS">Days</option>
                  <option value="MONTHS">Months</option>
                </select>
              </Field>
            </>
          ) : null}
        </div>
        <button className="btn" disabled={action.busy}>
          Work out the date
        </button>
      </form>
      {result ? (
        <div className="next-date" aria-live="polite" data-testid="calc-result">
          <div className="title">Due {fmtDay(result.dueDate)}</div>
          <ul className="meta">
            {result.explanation.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {result.vacationWarning ? <Notice tone="warn">{result.vacationWarning}</Notice> : null}
          {result.rule ? (
            <p className="meta">
              {result.rule.source} <RuleBasis rule={result.rule} />
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function ConfirmRule({ rule, onDone }: { rule: CourtRuleView; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [amount, setAmount] = useState(String(rule.amount));
  const [note, setNote] = useState(rule.confirmed?.note ?? '');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`court/rules/${rule.id}`, { body: { amount: Number(amount), note: note || undefined } });
          await onDone();
          return `${rule.title}: ${unitLabel(Number(amount), rule.unit)} confirmed for the firm.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label={rule.unit === 'DAYS' ? 'Days' : 'Months'}>
          <input type="number" min={1} max={3650} required value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Note (optional)" hint="e.g. the Order and rule you checked">
          <input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Confirm for the firm
      </button>
    </form>
  );
}

function AddDays({ onDone }: { onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [kind, setKind] = useState<'HOLIDAY' | 'VACATION'>('HOLIDAY');
  const [name, setName] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const r = await api<{ added: number }>('court/calendar', { body: { kind, name, from, to: to || undefined } });
          setName('');
          setFrom('');
          setTo('');
          await onDone();
          return `${r.added} day${r.added === 1 ? '' : 's'} added.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Type">
          <select value={kind} onChange={(e) => setKind(e.target.value as 'HOLIDAY' | 'VACATION')}>
            <option value="HOLIDAY">Declared public holiday</option>
            <option value="VACATION">Court vacation</option>
          </select>
        </Field>
        <Field label="Name">
          <input required minLength={3} maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Eid-el-Fitr" />
        </Field>
        <Field label="From">
          <input type="date" required value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To (optional)">
          <input type="date" min={from} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      <button className="btn btn-small" disabled={action.busy}>
        Add to the calendar
      </button>
    </form>
  );
}

function RemoveDay({ id, onDone }: { id: string; onDone: () => Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  return (
    <button
      type="button"
      className="btn btn-secondary btn-small"
      disabled={action.busy}
      onClick={() =>
        void action.run(async () => {
          await api(`court/calendar/${id}`, { method: 'DELETE' });
          await onDone();
          return 'Removed.';
        })
      }
    >
      Remove
    </button>
  );
}

export default function CourtRulesPage() {
  const can = useCan();
  const canConfirm = can('court_rules:confirm');
  const { data, error, loading, reload } = useApiQuery<RulesData>('court/rules');
  const courts = Object.keys(COURT_LABELS) as CourtCode[];
  const unconfirmed = data?.rules.filter((r) => r.basis === 'CHECK' && !r.confirmed).length ?? 0;

  return (
    <>
      <p className="crumbs">
        <Link href="/workspace/court">← Court diary</Link>
      </p>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Court rules &amp; calendar</h1>
          <p>The time limits LegalOS uses for litigation deadlines, and the days your registries are closed.</p>
        </div>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <Calculator rules={data.rules} />

          <section className="card" aria-labelledby="rules-h">
            <h2 id="rules-h">Time limits</h2>
            <Notice tone="warn">
              Appeal periods come from statute. Every other day count is a starting point taken from the rules as
              published. A partner should check each one against the current rules and confirm it before the firm relies
              on it.{unconfirmed ? ` ${unconfirmed} still to confirm.` : ''}
            </Notice>
            {courts.map((court) => {
              const rows = data.rules.filter((r) => r.courts.includes(court));
              if (!rows.length) return null;
              return (
                <div key={court}>
                  <h3>{COURT_LABELS[court]}</h3>
                  <ul className="list">
                    {rows.map((r) => (
                      <li key={`${court}-${r.id}`} style={{ display: 'block' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <div className="main">
                            <div className="title">
                              {r.title}: {unitLabel(r.amount, r.unit)}
                            </div>
                            <div className="meta">
                              From {r.startsFrom.toLowerCase()} · {r.source}
                              {r.amount !== r.defaultAmount ? ` · default was ${unitLabel(r.defaultAmount, r.unit)}` : ''}
                              {r.confirmed?.note ? ` · ${r.confirmed.note}` : ''}
                            </div>
                            {r.note ? <div className="meta">{r.note}</div> : null}
                          </div>
                          <RuleBasis rule={r} />
                        </div>
                        {canConfirm && r.basis === 'CHECK' && court === r.courts[0] ? (
                          <Disclosure summary={r.confirmed ? 'Change the day count' : 'Check and confirm'}>
                            <ConfirmRule rule={r} onDone={reload} />
                          </Disclosure>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </section>

          <section className="card" aria-labelledby="cal-h">
            <h2 id="cal-h">Holidays and court vacations</h2>
            <p className="hint">
              Weekends, New Year, Good Friday, Easter Monday, Workers&apos; Day, Democracy Day, Independence Day, Christmas and
              Boxing Day are built in. Add Sallah and Maulud holidays when the Federal Government declares them, and your
              courts&apos; vacation periods.
            </p>
            {canConfirm ? (
              <Disclosure summary="Add a holiday or vacation">
                <AddDays onDone={reload} />
              </Disclosure>
            ) : null}
            <h3>Added by the firm</h3>
            {data.firmDays.length === 0 ? <Empty>Nothing added yet.</Empty> : null}
            <ul className="list">
              {data.firmDays.map((d) => (
                <li key={d.id}>
                  <div className="main">
                    <div className="title">{fmtDay(d.day)}</div>
                    <div className="meta">
                      {d.name} · {d.kind === 'VACATION' ? 'Court vacation' : 'Public holiday'}
                    </div>
                  </div>
                  {canConfirm ? <RemoveDay id={d.id} onDone={reload} /> : null}
                </li>
              ))}
            </ul>
            <h3>Coming public holidays</h3>
            <ul className="list">
              {data.publicHolidays.slice(0, 10).map((h) => (
                <li key={h.date}>
                  <div className="main">
                    <div className="title">{fmtDay(h.date)}</div>
                    <div className="meta">{h.name}</div>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </>
  );
}
