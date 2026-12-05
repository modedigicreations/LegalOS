import { NextResponse, type NextRequest } from 'next/server';
import {
  REFRESH_COOKIE,
  clearSessionCookies,
  decodeJwtPayload,
  forbiddenOrigin,
  isSameOrigin,
  noStore,
  postApiJson,
  readProfile,
  setSessionCookies,
  type SessionProfile,
} from '@/lib/server/backend';

/**
 * Swaps the refresh cookie for a new access token (rotating the refresh token).
 * Returns 401 when there is nothing valid to refresh.
 */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return forbiddenOrigin();
  const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value;
  if (!refreshToken) {
    return NextResponse.json({ message: 'No session.' }, { status: 401, headers: noStore });
  }

  let result: Awaited<ReturnType<typeof postApiJson>>;
  try {
    result = await postApiJson(req, '/api/v1/auth/refresh', { refreshToken });
  } catch {
    return NextResponse.json(
      { message: 'The LegalOS API is unreachable.' },
      { status: 503, headers: noStore },
    );
  }
  const { res, data } = result;
  if (!res.ok || !data || typeof data.accessToken !== 'string') {
    // Only drop the cookie when the API rejected the token, not on an outage.
    const rejected = res.status >= 400 && res.status < 500;
    const response = NextResponse.json(
      { message: rejected ? 'Session expired. Please sign in again.' : 'Service unavailable.' },
      { status: rejected ? 401 : 503, headers: noStore },
    );
    if (rejected) clearSessionCookies(response);
    return response;
  }

  const claims = decodeJwtPayload(data.accessToken) ?? {};
  const previous = readProfile(req);
  const mode = claims.mode === 'PORTAL' ? 'PORTAL' : claims.mode === 'PLATFORM' ? 'PLATFORM' : 'WORKSPACE';
  const same = previous && previous.user.id === claims.sub && previous.mode === mode ? previous : null;
  const sameTenant = same?.tenant && same.tenant.id === claims.tenantId ? same.tenant : undefined;
  const profile: SessionProfile = {
    mode,
    user: {
      id: String(claims.sub ?? ''),
      email: String(claims.email ?? ''),
      fullName: same?.user.fullName,
      staffRole: typeof claims.staffRole === 'string' ? claims.staffRole : undefined,
    },
    tenant:
      mode === 'WORKSPACE'
        ? {
            id: String(claims.tenantId ?? ''),
            name: sameTenant?.name ?? 'Workspace',
            tenantType: sameTenant?.tenantType,
          }
        : undefined,
    mfaEnabled: claims.mfaEnabled === true,
  };
  const response = NextResponse.json(
    { accessToken: data.accessToken, profile },
    { headers: noStore },
  );
  setSessionCookies(response, String(data.refreshToken), profile);
  return response;
}
