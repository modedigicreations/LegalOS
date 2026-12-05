import { NextResponse, type NextRequest } from 'next/server';
import {
  forbiddenOrigin,
  isSameOrigin,
  noStore,
  postApiJson,
  relayError,
  setSessionCookies,
  type SessionProfile,
} from '@/lib/server/backend';

/** Creates a workspace and signs its first managing partner in. */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return forbiddenOrigin();
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ message: 'Invalid JSON body.' }, { status: 400 });
  }
  const { res, data } = await postApiJson(req, '/api/v1/auth/register-tenant', body);
  if (!res.ok || !data) return relayError(res.status, data);

  const tenant = data.tenant as { id: string; name: string; tenantType: string };
  const profile: SessionProfile = {
    mode: 'WORKSPACE',
    user: data.user as SessionProfile['user'],
    tenant: { id: tenant.id, name: tenant.name, tenantType: tenant.tenantType },
    mfaEnabled: true,
  };
  // The TOTP secret is returned once so the user can add it to an authenticator app.
  const response = NextResponse.json(
    {
      accessToken: data.accessToken,
      profile,
      tenant: data.tenant,
      mfaProvisioning: data.mfaProvisioning,
    },
    { headers: noStore },
  );
  setSessionCookies(response, String(data.refreshToken), profile);
  return response;
}
