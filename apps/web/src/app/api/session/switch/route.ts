import { NextResponse, type NextRequest } from 'next/server';
import {
  REFRESH_COOKIE,
  callApi,
  decodeJwtPayload,
  forbiddenOrigin,
  isSameOrigin,
  noStore,
  postApiJson,
  relayError,
  setSessionCookies,
  type SessionProfile,
} from '@/lib/server/backend';

/**
 * Moves a signed-in staff member to another of their workspaces. The API
 * checks the bearer token and membership and issues a new session; this
 * handler swaps the refresh cookie and signs the old session out.
 */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return forbiddenOrigin();
  const authorization = req.headers.get('authorization');
  if (!authorization) {
    return NextResponse.json({ message: 'No session.' }, { status: 401, headers: noStore });
  }
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ message: 'Invalid JSON body.' }, { status: 400 });
  }

  let res: Response;
  let data: Record<string, unknown> | null = null;
  try {
    res = await callApi(req, '/api/v1/auth/switch-workspace', {
      method: 'POST',
      body: JSON.stringify({ tenantId: body.tenantId }),
      headers: { 'content-type': 'application/json', authorization },
    });
    data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  } catch {
    return NextResponse.json({ message: 'The LegalOS API is unreachable.' }, { status: 502, headers: noStore });
  }
  if (!res.ok || !data) return relayError(res.status, data);

  const oldRefresh = req.cookies.get(REFRESH_COOKIE)?.value;
  if (oldRefresh) {
    await postApiJson(req, '/api/v1/auth/logout', { refreshToken: oldRefresh }).catch(() => undefined);
  }

  const profile: SessionProfile = {
    mode: 'WORKSPACE',
    user: data.user as SessionProfile['user'],
    tenant: data.tenant as SessionProfile['tenant'],
    mfaEnabled: decodeJwtPayload(String(data.accessToken))?.mfaEnabled === true,
  };
  const response = NextResponse.json({ accessToken: data.accessToken, profile }, { headers: noStore });
  setSessionCookies(response, String(data.refreshToken), profile);
  return response;
}
