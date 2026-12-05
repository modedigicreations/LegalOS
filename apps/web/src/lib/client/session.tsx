'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type SessionMode = 'WORKSPACE' | 'PORTAL' | 'PLATFORM';

/** Landing page for each kind of session. */
export function homeFor(mode: SessionMode | undefined): string {
  return mode === 'PORTAL' ? '/portal' : mode === 'PLATFORM' ? '/platform' : '/workspace';
}

export interface SessionProfile {
  mode: SessionMode;
  user: { id: string; email: string; fullName?: string; staffRole?: string };
  tenant?: { id: string; name: string; tenantType?: string };
  mfaEnabled?: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

/** Turns a Nest error body (string, string[] or zod flatten output) into one readable line. */
export function describeError(body: unknown, fallback = 'Request failed.'): string {
  if (!body || typeof body !== 'object') return fallback;
  const msg = (body as { message?: unknown }).message;
  if (typeof msg === 'string') return msg;
  if (Array.isArray(msg)) return msg.join(' ');
  if (msg && typeof msg === 'object') {
    const flat = msg as { formErrors?: string[]; fieldErrors?: Record<string, string[]> };
    const parts = [...(flat.formErrors ?? [])];
    for (const [field, errs] of Object.entries(flat.fieldErrors ?? {})) {
      parts.push(`${field}: ${errs.join(', ')}`);
    }
    if (parts.length) return parts.join(' · ');
  }
  return fallback;
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
}

type ApiFn = <T = unknown>(path: string, options?: ApiOptions) => Promise<T>;

interface StepUpRequest {
  purpose: string;
  resolve: (code: string | null) => void;
}

interface SessionContextValue {
  status: 'loading' | 'anonymous' | 'authenticated';
  profile: SessionProfile | null;
  api: ApiFn;
  login: (input: {
    mode: SessionMode;
    email: string;
    password: string;
    totpCode?: string;
    tenantId?: string;
  }) => Promise<SessionProfile>;
  register: (input: Record<string, unknown>) => Promise<{
    profile: SessionProfile;
    mfaProvisioning: { totpSecretBase32: string; otpAuthUri: string };
    tenant: Record<string, unknown>;
  }>;
  logout: () => Promise<void>;
  switchWorkspace: (tenantId: string) => Promise<SessionProfile>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

const STEP_UP_ERRORS = /^(STEP_UP_MFA_REQUIRED|INVALID_STEP_UP_TOKEN|STEP_UP_TOKEN_ALREADY_USED)\b/;

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

async function postSession(path: string, body?: unknown) {
  const res = await fetch(`/api/session/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await readJson(res);
  if (!res.ok) throw new ApiError(describeError(data), res.status, data);
  return data as Record<string, unknown>;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionContextValue['status']>('loading');
  const [profile, setProfile] = useState<SessionProfile | null>(null);
  const [stepUp, setStepUp] = useState<StepUpRequest | null>(null);
  const accessToken = useRef<string | null>(null);
  const refreshing = useRef<Promise<boolean> | null>(null);

  const adopt = useCallback((data: Record<string, unknown>) => {
    accessToken.current = String(data.accessToken);
    const p = data.profile as SessionProfile;
    setProfile(p);
    setStatus('authenticated');
    return p;
  }, []);

  const signedOut = useCallback(() => {
    accessToken.current = null;
    setProfile(null);
    setStatus('anonymous');
  }, []);

  /**
   * One refresh at a time per tab, and across tabs via the Web Locks API, so
   * two tabs never present the same refresh token (which the API treats as
   * token theft and answers by revoking the whole session).
   */
  const refresh = useCallback((): Promise<boolean> => {
    if (refreshing.current) return refreshing.current;
    const run = async () => {
      try {
        adopt(await postSession('refresh'));
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) signedOut();
        else if (!accessToken.current) setStatus('anonymous');
        return false;
      }
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const p = (
      locks ? (locks.request('legalos-session-refresh', run) as unknown as Promise<boolean>) : run()
    ).finally(() => {
      refreshing.current = null;
    });
    refreshing.current = p;
    return p;
  }, [adopt, signedOut]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const askForStepUp = useCallback(
    (purpose: string) =>
      new Promise<string | null>((resolve) => {
        setStepUp({ purpose, resolve });
      }),
    [],
  );

  const api = useCallback<ApiFn>(
    async <T,>(path: string, options: ApiOptions = {}): Promise<T> => {
      const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query ?? {})) {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      }
      const url = `/api/backend/${path.replace(/^\/+/, '')}${qs.size ? `?${qs}` : ''}`;

      const send = async (stepUpToken?: string) => {
        const headers: Record<string, string> = {};
        if (accessToken.current) headers.authorization = `Bearer ${accessToken.current}`;
        if (stepUpToken) headers['x-step-up-token'] = stepUpToken;
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          credentials: 'omit',
          cache: 'no-store',
        });
        return { res, data: await readJson(res) };
      };

      let { res, data } = await send();
      if (res.status === 401 && (await refresh())) {
        ({ res, data } = await send());
      }

      let message = describeError(data);
      for (let attempt = 0; res.status === 403 && STEP_UP_ERRORS.test(message) && attempt < 2; attempt++) {
        const purpose = /"([a-z_]+:[a-z_]+)"/.exec(message)?.[1];
        if (!purpose) break;
        const code = await askForStepUp(purpose);
        if (!code) throw new ApiError('Verification cancelled.', 403, data);
        const tokenRes = await fetch('/api/backend/auth/mfa/step-up', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken.current ?? ''}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ totpCode: code, purpose }),
          credentials: 'omit',
          cache: 'no-store',
        });
        const tokenData = await readJson(tokenRes);
        if (!tokenRes.ok) {
          throw new ApiError(describeError(tokenData), tokenRes.status, tokenData);
        }
        ({ res, data } = await send(String((tokenData as { stepUpToken: string }).stepUpToken)));
        message = describeError(data);
      }

      if (res.status === 401) signedOut();
      if (!res.ok) throw new ApiError(message, res.status, data);
      return data as T;
    },
    [askForStepUp, refresh, signedOut],
  );

  const login = useCallback<SessionContextValue['login']>(
    async (input) => adopt(await postSession('login', input)),
    [adopt],
  );

  const register = useCallback<SessionContextValue['register']>(
    async (input) => {
      const data = await postSession('register', input);
      const p = adopt(data);
      return {
        profile: p,
        mfaProvisioning: data.mfaProvisioning as { totpSecretBase32: string; otpAuthUri: string },
        tenant: data.tenant as Record<string, unknown>,
      };
    },
    [adopt],
  );

  const logout = useCallback(async () => {
    try {
      await postSession('logout');
    } finally {
      signedOut();
    }
  }, [signedOut]);

  const switchWorkspace = useCallback<SessionContextValue['switchWorkspace']>(
    async (tenantId) => {
      const run = async () => {
        const res = await fetch('/api/session/switch', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${accessToken.current ?? ''}`,
          },
          body: JSON.stringify({ tenantId }),
          credentials: 'same-origin',
          cache: 'no-store',
        });
        const data = await readJson(res);
        if (!res.ok) throw new ApiError(describeError(data), res.status, data);
        return adopt(data as Record<string, unknown>);
      };
      // Hold the refresh lock so no other tab rotates the old token mid-switch.
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      return locks
        ? (locks.request('legalos-session-refresh', run) as unknown as Promise<SessionProfile>)
        : run();
    },
    [adopt],
  );

  const value = useMemo(
    () => ({ status, profile, api, login, register, logout, switchWorkspace }),
    [status, profile, api, login, register, logout, switchWorkspace],
  );

  return (
    <SessionContext.Provider value={value}>
      {children}
      {stepUp ? (
        <StepUpDialog
          purpose={stepUp.purpose}
          onDone={(code) => {
            stepUp.resolve(code);
            setStepUp(null);
          }}
        />
      ) : null}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside <SessionProvider>.');
  return ctx;
}

const PURPOSE_LABELS: Record<string, string> = {
  'ai:review_verify': 'verify an AI review',
  'milestone:verify': 'verify a milestone',
  'payment_stage:verify': 'verify a payment',
  'ethical_wall:manage': 'change an ethical wall',
  'party_visibility:grant': 'share with portal parties',
  'tenant:manage_security': 'change workspace security',
};

function StepUpDialog({ purpose, onDone }: { purpose: string; onDone: (code: string | null) => void }) {
  const [code, setCode] = useState('');
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="stepup-title"
      onCancel={(e) => {
        e.preventDefault();
        onDone(null);
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (/^\d{6}$/.test(code)) onDone(code);
        }}
      >
        <h2 id="stepup-title">Confirm it&apos;s you</h2>
        <p>
          Enter the 6-digit code from your authenticator app to{' '}
          {PURPOSE_LABELS[purpose] ?? 'continue'}.
        </p>
        <div className="field">
          <label htmlFor="stepup-code">Authenticator code</label>
          <input
            id="stepup-code"
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            required
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          />
        </div>
        <div className="row-actions">
          <button type="button" className="btn btn-secondary" onClick={() => onDone(null)}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={code.length !== 6}>
            Verify
          </button>
        </div>
      </form>
    </dialog>
  );
}
