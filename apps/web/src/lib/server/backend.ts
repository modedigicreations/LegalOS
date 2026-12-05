import { NextResponse, type NextRequest } from 'next/server';

/**
 * Server-only helpers for the web app's backend-for-frontend (BFF).
 *
 * The browser never sees a refresh token: it lives in an httpOnly,
 * SameSite=Strict cookie and only these route handlers read it. The short-lived
 * access token is handed to the page and kept in memory.
 */

export const API_URL = (process.env.LEGALOS_API_URL ?? 'http://127.0.0.1:4200').replace(/\/+$/, '');

const SECURE_COOKIES = process.env.NODE_ENV === 'production';

/** `__Host-` cookies need HTTPS, so the prefix is only used in production. */
export const REFRESH_COOKIE = SECURE_COOKIES ? '__Host-legalos_rt' : 'legalos_rt';
export const PROFILE_COOKIE = SECURE_COOKIES ? '__Host-legalos_profile' : 'legalos_profile';

const REFRESH_MAX_AGE_S = 7 * 24 * 60 * 60; // matches the API's refresh lifetime

export type SessionMode = 'WORKSPACE' | 'PORTAL' | 'PLATFORM';

export interface SessionProfile {
  mode: SessionMode;
  user: { id: string; email: string; fullName?: string; staffRole?: string };
  tenant?: { id: string; name: string; tenantType?: string };
  mfaEnabled?: boolean;
}

/**
 * Rejects cross-site requests to cookie-authenticated handlers. SameSite=Strict
 * already stops the cookie riding along, this is the second layer.
 */
export function isSameOrigin(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.get('origin');
  if (!origin) return site === 'same-origin';
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function forbiddenOrigin() {
  return NextResponse.json({ message: 'Cross-site request refused.' }, { status: 403 });
}

/**
 * The client IP to pass on for the API's per-IP rate limits. Only forwarded
 * when LEGALOS_WEB_FORWARD_CLIENT_IP=true, i.e. when the web app sits behind a
 * proxy that sets X-Forwarded-For itself; otherwise a client could forge it.
 */
function clientIp(req: NextRequest): string | null {
  if (process.env.LEGALOS_WEB_FORWARD_CLIENT_IP !== 'true') return null;
  const xff = req.headers.get('x-forwarded-for');
  if (!xff) return null;
  const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

export async function callApi(
  req: NextRequest,
  path: string,
  init: { method: string; body?: BodyInit | null; headers?: Record<string, string> },
): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
  const ip = clientIp(req);
  if (ip) headers['x-forwarded-for'] = ip;
  return fetch(`${API_URL}${path}`, {
    method: init.method,
    body: init.body ?? undefined,
    headers,
    cache: 'no-store',
    redirect: 'manual',
  });
}

export async function postApiJson(req: NextRequest, path: string, body: unknown) {
  const res = await callApi(req, path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { res, data: data as Record<string, unknown> | null };
}

export function setSessionCookies(
  response: NextResponse,
  refreshToken: string,
  profile: SessionProfile,
) {
  const base = {
    httpOnly: true,
    secure: SECURE_COOKIES,
    sameSite: 'strict' as const,
    path: '/',
    maxAge: REFRESH_MAX_AGE_S,
  };
  response.cookies.set(REFRESH_COOKIE, refreshToken, base);
  response.cookies.set(
    PROFILE_COOKIE,
    Buffer.from(JSON.stringify(profile), 'utf8').toString('base64url'),
    base,
  );
}

export function clearSessionCookies(response: NextResponse) {
  for (const name of [REFRESH_COOKIE, PROFILE_COOKIE]) {
    response.cookies.set(name, '', {
      httpOnly: true,
      secure: SECURE_COOKIES,
      sameSite: 'strict',
      path: '/',
      maxAge: 0,
    });
  }
}

export function readProfile(req: NextRequest): SessionProfile | null {
  const raw = req.cookies.get(PROFILE_COOKIE)?.value;
  if (!raw) return null;
  try {
    const p = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as SessionProfile;
    return p && (p.mode === 'WORKSPACE' || p.mode === 'PORTAL' || p.mode === 'PLATFORM') ? p : null;
  } catch {
    return null;
  }
}

/** Reads claims from an access token the API just issued (no verification needed here). */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Relays an API error body to the browser without leaking upstream headers. */
export function relayError(status: number, data: unknown) {
  const safeStatus = status >= 400 && status < 600 ? status : 502;
  return NextResponse.json(data ?? { message: 'Request failed.' }, { status: safeStatus });
}

export const noStore = { 'cache-control': 'no-store' };
