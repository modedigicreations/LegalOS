import { NextResponse, type NextRequest } from 'next/server';
import {
  REFRESH_COOKIE,
  clearSessionCookies,
  forbiddenOrigin,
  isSameOrigin,
  noStore,
  postApiJson,
} from '@/lib/server/backend';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return forbiddenOrigin();
  const refreshToken = req.cookies.get(REFRESH_COOKIE)?.value;
  if (refreshToken) {
    try {
      await postApiJson(req, '/api/v1/auth/logout', { refreshToken });
    } catch {
      // Still clear the cookies; the token expires on its own.
    }
  }
  const response = NextResponse.json({ signedOut: true }, { headers: noStore });
  clearSessionCookies(response);
  return response;
}
