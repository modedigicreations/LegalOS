import { NextResponse, type NextRequest } from 'next/server';
import { callApi, forbiddenOrigin, isSameOrigin, noStore } from '@/lib/server/backend';

/**
 * Same-origin pass-through to the API so the browser only ever talks to this
 * origin. Authentication is the bearer access token the page holds in memory;
 * cookies are never forwarded. Session endpoints are not reachable this way:
 * they go through /api/session/*, which owns the refresh cookie.
 */
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
const BLOCKED = new Set([
  'auth/login-workspace',
  'auth/login-portal',
  'auth/login-platform',
  'auth/switch-workspace',
  'auth/register-tenant',
  'auth/refresh',
  'auth/logout',
]);
const MAX_BODY_BYTES = 30 * 1024 * 1024;

async function forward(req: NextRequest, ctx: RouteContext<'/api/backend/[...path]'>) {
  const { path } = await ctx.params;
  if (!path.length || path.some((p) => !SEGMENT.test(p))) {
    return NextResponse.json({ message: 'Not found.' }, { status: 404 });
  }
  const joined = path.join('/');
  // The API matches routes case-insensitively, so the block list must too.
  if (BLOCKED.has(joined.toLowerCase())) {
    return NextResponse.json({ message: 'Not found.' }, { status: 404 });
  }
  if (req.method !== 'GET' && !isSameOrigin(req)) return forbiddenOrigin();

  const headers: Record<string, string> = {};
  const auth = req.headers.get('authorization');
  if (auth) headers.authorization = auth;
  const stepUp = req.headers.get('x-step-up-token');
  if (stepUp) headers['x-step-up-token'] = stepUp;
  // Recorded on electronic signatures, so pass it through (trimmed).
  const ua = req.headers.get('user-agent');
  if (ua) headers['user-agent'] = ua.slice(0, 300);

  let body: ArrayBuffer | undefined;
  if (req.method !== 'GET') {
    const declared = Number(req.headers.get('content-length') ?? 0);
    if (declared > MAX_BODY_BYTES) {
      return NextResponse.json({ message: 'Upload too large.' }, { status: 413 });
    }
    body = await req.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) {
      return NextResponse.json({ message: 'Upload too large.' }, { status: 413 });
    }
    headers['content-type'] = 'application/json';
  }

  let upstream: Response;
  try {
    upstream = await callApi(req, `/api/v1/${joined}${req.nextUrl.search}`, {
      method: req.method,
      body: body ?? null,
      headers,
    });
  } catch {
    return NextResponse.json({ message: 'The LegalOS API is unreachable.' }, { status: 502 });
  }

  const responseHeaders: Record<string, string> = { ...noStore };
  const type = upstream.headers.get('content-type');
  if (type) responseHeaders['content-type'] = type;
  const payload = upstream.status === 204 ? null : await upstream.arrayBuffer();
  return new NextResponse(payload, { status: upstream.status, headers: responseHeaders });
}

export const GET = forward;
export const POST = forward;
export const PATCH = forward;
export const DELETE = forward;
