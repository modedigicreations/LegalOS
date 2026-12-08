'use client';

import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { ApiError, useSession, type ApiOptions } from '@/lib/client/session';

/* ---------------- data loading ---------------- */

export function useApiQuery<T>(path: string | null, query?: ApiOptions['query']) {
  const { api, status } = useSession();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const queryKey = JSON.stringify(query ?? {});
  const seq = useRef(0);

  const reload = useCallback(async () => {
    if (!path || status !== 'authenticated') return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const result = await api<T>(path, { query: JSON.parse(queryKey) });
      if (mine === seq.current) {
        setData(result);
        setError(null);
      }
    } catch (err) {
      if (mine === seq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [api, path, queryKey, status]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, loading, reload };
}

/* ---------------- page-level confirmations ---------------- */

const FlashContext = createContext<((message: string) => void) | null>(null);

/**
 * Holds a confirmation above the page so it survives the form that produced
 * it unmounting (e.g. a review panel that disappears once the item is
 * verified). Cleared when `resetKey` changes, i.e. on navigation.
 */
export function FlashArea({ resetKey, children }: { resetKey: string; children: ReactNode }) {
  const [message, setMessage] = useState<{ text: string; key: string } | null>(null);
  const flash = useCallback((text: string) => setMessage({ text, key: resetKey }), [resetKey]);
  const visible = message && message.key === resetKey ? message.text : null;
  return (
    <FlashContext.Provider value={flash}>
      {children}
      <div className="flash" role="status" aria-live="polite">
        {visible ? (
          <div className="flash-inner">
            <span>{visible}</span>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => setMessage(null)}>
              Dismiss
            </button>
          </div>
        ) : null}
      </div>
    </FlashContext.Provider>
  );
}

/**
 * Wraps a submit handler with busy / error / success state. The handler's
 * return value (a string) becomes the success message. With `persist`, the
 * message goes to the page's FlashArea instead, for forms that unmount once
 * they succeed.
 */
export function useAction(options: { persist?: boolean } = {}) {
  const flash = useContext(FlashContext);
  const toFlash = options.persist && flash ? flash : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const run = useCallback(async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const msg = await fn();
      if (msg) {
        if (toFlash) toFlash(msg);
        else setMessage(msg);
      }
      return true;
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [toFlash]);
  return { busy, error, message, run, setError, setMessage };
}

/* ---------------- formatting ---------------- */

export function formatMoney(minor: number | string | null | undefined, currency = 'NGN') {
  if (minor === null || minor === undefined || minor === '') return '—';
  const n = Number(minor) / 100;
  try {
    return new Intl.NumberFormat('en-NG', { style: 'currency', currency }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

/** Parses "1,250,000.50" into minor units (kobo / cents). */
export function toMinor(value: string): number {
  const n = Number(value.replace(/[,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) throw new Error('Enter a valid amount.');
  return Math.round(n * 100);
}

export function formatDate(value: string | Date | null | undefined, withTime = false) {
  if (!value) return '—';
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
}

export function humanize(value: string | null | undefined) {
  if (!value) return '—';
  return value
    .toLowerCase()
    .split('_')
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');
}

const OK = new Set([
  'ACTIVE',
  'VERIFIED',
  'EDITED_AND_VERIFIED',
  'FULFILLED',
  'PAID',
  'LAWYER_VERIFIED',
  'PROMOTED_TO_VAULT',
  'COMPLETED',
  'READY_FOR_PAYMENT',
]);
const WARN = new Set([
  'PENDING',
  'PENDING_REVIEW',
  'IN_PROGRESS',
  'INTAKE',
  'DRAFT',
  'INVOICED',
  'UNBILLED',
  'PROOF_SUBMITTED',
  'QUARANTINED_PENDING_REVIEW',
  'LOCKED_PENDING_MILESTONES',
  'ON_HOLD',
]);
const DANGER = new Set(['OVERDUE', 'REJECTED', 'ISSUE_FLAGGED', 'TERMINATED', 'EXPIRED', 'CANCELLED']);

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = status ?? '';
  const tone = OK.has(s) ? 'badge-ok' : DANGER.has(s) ? 'badge-danger' : WARN.has(s) ? 'badge-warn' : '';
  return <span className={`badge ${tone}`}>{humanize(s)}</span>;
}

/* ---------------- files ---------------- */

export const ALLOWED_UPLOAD_TYPES =
  '.pdf,.txt,.png,.jpg,.jpeg,.docx,application/pdf,text/plain,image/png,image/jpeg,application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function guessMimeType(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase();
  return (
    {
      pdf: 'application/pdf',
      txt: 'text/plain',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }[ext ?? ''] ?? 'application/octet-stream'
  );
}

export function saveBase64File(fileName: string, mimeType: string, contentBase64: string) {
  const bin = atob(contentBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // Always a plain download: never let an uploaded file render in this origin.
  void mimeType;
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- small components ---------------- */

export function Notice({ tone, children }: { tone: 'error' | 'ok' | 'warn'; children: ReactNode }) {
  if (!children) return null;
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function ActionStatus({ error, message }: { error: string | null; message: string | null }) {
  return (
    <>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {message ? <Notice tone="ok">{message}</Notice> : null}
    </>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="loading" role="status">
      {label}
    </p>
  );
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactElement<{ id?: string; 'aria-describedby'?: string }>;
  className?: string;
}) {
  const auto = useId();
  const id = children.props.id ?? auto;
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <div className={`field ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <span className="hint" id={hintId}>
          {hint}
        </span>
      ) : null}
      {cloneElement(children, { id, 'aria-describedby': hintId })}
    </div>
  );
}

export function Check({
  label,
  checked,
  onChange,
  name,
  disabled,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  name?: string;
  disabled?: boolean;
}) {
  return (
    <label className="check">
      <input type="checkbox" name={name} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

export function Options({ values, labels }: { values: readonly string[]; labels?: Record<string, string> }) {
  return (
    <>
      {values.map((v) => (
        <option key={v} value={v}>
          {labels?.[v] ?? humanize(v)}
        </option>
      ))}
    </>
  );
}

export function MultiCheck({
  legend,
  options,
  value,
  onChange,
}: {
  legend: string;
  options: readonly string[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  return (
    <fieldset>
      <legend>{legend}</legend>
      <div className="chips">
        {options.map((o) => (
          <Check
            key={o}
            label={humanize(o)}
            checked={value.includes(o)}
            onChange={(on) => onChange(on ? [...value, o] : value.filter((x) => x !== o))}
          />
        ))}
      </div>
    </fieldset>
  );
}

export function Disclosure({
  summary,
  children,
  open,
}: {
  summary: string;
  children: ReactNode;
  open?: boolean;
}) {
  return (
    <details className="disclosure" open={open}>
      <summary>{summary}</summary>
      <div className="body">{children}</div>
    </details>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function DueLabel({ days, status }: { days: number; status: string }) {
  if (status === 'FULFILLED' || status === 'CANCELLED') return <StatusBadge status={status} />;
  if (days < 0 || status === 'OVERDUE') return <span className="badge badge-danger">{Math.abs(days)}d overdue</span>;
  if (days === 0) return <span className="badge badge-danger">Due today</span>;
  return <span className={`badge ${days <= 7 ? 'badge-warn' : 'badge-info'}`}>in {days}d</span>;
}
