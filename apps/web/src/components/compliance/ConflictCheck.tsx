'use client';

import Link from 'next/link';
import { useState } from 'react';
import { CONFLICT_DECISION_LABELS, CONFLICT_SIDES, CONFLICT_SIDE_LABELS, type ConflictSide } from '@legalos/contracts';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Empty, Field, formatDate, useAction } from '@/components/ui';

export interface ConflictCheckView {
  id: string;
  matterId: string | null;
  description: string;
  names: Array<{ name: string; side: ConflictSide; sideLabel: string }>;
  hitCount: number;
  adverseCount: number;
  status: 'PENDING' | 'CLEAR' | 'WAIVED' | 'DECLINED';
  decisionNote: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  usedForMatterId: string | null;
  createdBy: string;
  createdAt: string;
  expired: boolean;
  hits: Array<{
    searchedName: string;
    side: ConflictSide;
    sourceLabel: string;
    strength: 'EXACT' | 'STRONG' | 'POSSIBLE';
    adverse: boolean;
    matchedName: string;
    matter: { id: string; reference: string | null; title: string | null; restricted: boolean } | null;
    enquiry: string | null;
  }>;
  hiddenHits: Array<{ searchedName: string; sourceLabel: string; strength: string; adverse: boolean }>;
  canDecide: boolean;
}

export interface ConflictCheckRow {
  id: string;
  description: string;
  names: Array<{ name: string; side: ConflictSide }>;
  hitCount: number;
  adverseCount: number;
  status: ConflictCheckView['status'];
  decidedBy: string | null;
  createdBy: string;
  createdAt: string;
  matterId: string | null;
  usedForMatterId: string | null;
  usedForReference: string | null;
  usable: boolean;
}

export const STATUS_BADGE: Record<ConflictCheckView['status'], string> = {
  PENDING: 'badge-warn',
  CLEAR: 'badge-ok',
  WAIVED: 'badge-ok',
  DECLINED: 'badge-danger',
};

const STRENGTH_LABEL = { EXACT: 'Same name', STRONG: 'Very close', POSSIBLE: 'Possible' } as const;

export function RunConflictCheck({ matterId, onDone }: { matterId?: string; onDone: (c: ConflictCheckView) => void | Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [description, setDescription] = useState('');
  const [names, setNames] = useState<Array<{ name: string; side: ConflictSide }>>([
    { name: '', side: 'CLIENT' },
    { name: '', side: 'OTHER_SIDE' },
  ]);
  const setAt = (i: number, patch: Partial<{ name: string; side: ConflictSide }>) =>
    setNames((p) => p.map((n, j) => (j === i ? { ...n, ...patch } : n)));
  return (
    <form
      data-testid="conflict-form"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const c = await api<ConflictCheckView>('compliance/conflict-checks', {
            body: { description, matterId, names: names.filter((n) => n.name.trim().length >= 2) },
          });
          await onDone(c);
          return c.hitCount === 0
            ? 'No matches anywhere in the firm. The check is cleared.'
            : `${c.hitCount} possible ${c.hitCount === 1 ? 'match' : 'matches'}${c.adverseCount ? `, ${c.adverseCount} against someone we act or acted for` : ''}. A partner or compliance officer must decide.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="What the work is" hint="e.g. Purchase of Plot 7, Lekki, for Mr Okoro">
        <input required minLength={3} maxLength={300} value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      {names.map((n, i) => (
        <div className="form-grid" key={i}>
          <Field label={`Name ${i + 1}`} hint={i === 0 ? 'People and companies: include directors, guarantors and the other side' : undefined}>
            <input
              required={i === 0}
              minLength={2}
              maxLength={200}
              value={n.name}
              onChange={(e) => setAt(i, { name: e.target.value })}
              aria-label={`Name ${i + 1}`}
            />
          </Field>
          <Field label="Who they are">
            <select value={n.side} onChange={(e) => setAt(i, { side: e.target.value as ConflictSide })} aria-label={`Who name ${i + 1} is`}>
              {CONFLICT_SIDES.map((s) => (
                <option key={s} value={s}>
                  {CONFLICT_SIDE_LABELS[s]}
                </option>
              ))}
            </select>
          </Field>
        </div>
      ))}
      {names.length < 20 ? (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => setNames((p) => [...p, { name: '', side: 'RELATED' }])}>
          Add another name
        </button>
      ) : null}{' '}
      <button className="btn" disabled={action.busy}>
        {action.busy ? 'Searching…' : 'Search the firm'}
      </button>
    </form>
  );
}

function Decide({ check, onDone }: { check: ConflictCheckView; onDone: (c: ConflictCheckView) => void | Promise<void> }) {
  const { api } = useSession();
  const action = useAction({ persist: true });
  const [decision, setDecision] = useState<'CLEAR' | 'WAIVED' | 'DECLINED'>(check.adverseCount ? 'DECLINED' : 'CLEAR');
  const [note, setNote] = useState('');
  const blockedClear = check.hiddenHits.length > 0;
  return (
    <form
      data-testid="conflict-decide"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          const c = await api<ConflictCheckView>(`compliance/conflict-checks/${check.id}/decision`, { body: { decision, note: note || undefined } });
          await onDone(c);
          return `Recorded: ${CONFLICT_DECISION_LABELS[decision]}.`;
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <div className="form-grid">
        <Field label="Decision">
          <select value={decision} onChange={(e) => setDecision(e.target.value as typeof decision)}>
            {(['CLEAR', 'WAIVED', 'DECLINED'] as const).map((d) => (
              <option key={d} value={d} disabled={blockedClear && d !== 'DECLINED'}>
                {CONFLICT_DECISION_LABELS[d]}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label={decision === 'CLEAR' ? 'Note (optional)' : 'Reason'}
          hint={decision === 'WAIVED' ? 'Who consented, how and when' : undefined}
          className="span-2"
        >
          <textarea rows={2} required={decision !== 'CLEAR'} minLength={decision === 'CLEAR' ? undefined : 10} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      {blockedClear ? (
        <p className="hint">Some matches are in restricted matters you cannot open. Only someone on those matters can clear or waive this.</p>
      ) : null}
      <p className="hint">The decision is final. If things change, run a new check.</p>
      <button className="btn" disabled={action.busy}>
        Record decision
      </button>
    </form>
  );
}

export function ConflictCheckResult({ check, onChange }: { check: ConflictCheckView; onChange: (c: ConflictCheckView) => void | Promise<void> }) {
  return (
    <div data-testid="conflict-result" style={{ marginTop: "1rem", paddingTop: "1rem", borderTop: "1px solid var(--border, #e2e5ea)" }}>
      <div className="money-row">
        <div className="main">
          <div className="title">{check.description}</div>
          <div className="meta">
            {check.names.map((n) => `${n.name} (${n.sideLabel.toLowerCase()})`).join(' · ')}
          </div>
          <div className="meta">
            Run by {check.createdBy} on {formatDate(check.createdAt, true)}
            {check.expired && !check.usedForMatterId ? ' · more than 90 days old' : ''}
          </div>
        </div>
        <span className={`badge ${STATUS_BADGE[check.status]}`}>{CONFLICT_DECISION_LABELS[check.status]}</span>
      </div>
      {check.decidedBy && check.status !== 'PENDING' ? (
        <p className="meta">
          Decided by {check.decidedBy}
          {check.decidedAt ? ` on ${formatDate(check.decidedAt, true)}` : ''}
          {check.decisionNote ? `: ${check.decisionNote}` : ''}
        </p>
      ) : null}
      {check.hits.length === 0 && check.hiddenHits.length === 0 ? <Empty>No matches anywhere in the firm.</Empty> : null}
      {check.hits.length ? (
        <ul className="list" data-testid="conflict-hits">
          {check.hits.map((h, i) => (
            <li key={i} style={{ display: 'block' }}>
              <div className="money-row">
                <div className="main">
                  <div className="title">
                    {h.matchedName} <span className="meta">for “{h.searchedName}”</span>
                  </div>
                  <div className="meta">
                    {h.sourceLabel}
                    {h.matter ? (
                      <>
                        {' · '}
                        <Link href={`/workspace/matters/${h.matter.id}`}>
                          {h.matter.reference} {h.matter.title}
                        </Link>
                        {h.matter.restricted ? ' (restricted)' : ''}
                      </>
                    ) : null}
                    {h.enquiry ? ` · ${h.enquiry}` : ''}
                  </div>
                </div>
                <span className={`badge ${h.adverse ? 'badge-danger' : ''}`}>{h.adverse ? 'Adverse' : STRENGTH_LABEL[h.strength]}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {check.hiddenHits.length ? (
        <div className="notice notice-warn" role="note" data-testid="conflict-hidden">
          {check.hiddenHits.length} {check.hiddenHits.length === 1 ? 'match is' : 'matches are'} in restricted matters you cannot open
          {check.hiddenHits.some((h) => h.adverse) ? ', and at least one is adverse' : ''}. Ask the managing partner.
          <ul>
            {check.hiddenHits.map((h, i) => (
              <li key={i}>
                “{h.searchedName}”: {h.sourceLabel.toLowerCase()} ({STRENGTH_LABEL[h.strength as keyof typeof STRENGTH_LABEL] ?? h.strength}
                {h.adverse ? ', adverse' : ''})
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {check.canDecide ? <Decide check={check} onDone={onChange} /> : null}
    </div>
  );
}
