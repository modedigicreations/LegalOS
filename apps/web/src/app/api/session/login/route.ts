import { NextResponse, type NextRequest } from 'next/server';
import {
  decodeJwtPayload,
  forbiddenOrigin,
  isSameOrigin,
  noStore,
  postApiJson,
  relayError,
  setSessionCookies,
  type SessionProfile,
} from '@/lib/server/backend';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return forbiddenOrigin();
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ message: 'Invalid JSON body.' }, { status: 400 });
  }
  const mode = body.mode === 'PORTAL' ? 'PORTAL' : body.mode === 'PLATFORM' ? 'PLATFORM' : 'WORKSPACE';
  const payload: Record<string, unknown> = { email: body.email, password: body.password };
  if (typeof body.totpCode === 'string' && body.totpCode) payload.totpCode = body.totpCode;
  if (mode === 'WORKSPACE' && typeof body.tenantId === 'string' && body.tenantId) {
    payload.tenantId = body.tenantId;
  }

  const { res, data } = await postApiJson(
    req,
    mode === 'PORTAL'
      ? '/api/v1/auth/login-portal'
      : mode === 'PLATFORM'
        ? '/api/v1/auth/login-platform'
        : '/api/v1/auth/login-workspace',
    payload,
  );
  if (!res.ok || !data) return relayError(res.status, data);

  const profile: SessionProfile = {
    mode,
    user: data.user as SessionProfile['user'],
    tenant: (data.tenant as SessionProfile['tenant']) ?? undefined,
    mfaEnabled: decodeJwtPayload(String(data.accessToken))?.mfaEnabled === true,
  };
  const response = NextResponse.json(
    { accessToken: data.accessToken, profile },
    { headers: noStore },
  );
  setSessionCookies(response, String(data.refreshToken), profile);
  return response;
}
