import { NextResponse, type NextRequest } from 'next/server';
import { publicUrl } from '@/lib/server/site';

/**
 * Sends page visits on any other hostname (e.g. the *.up.railway.app address)
 * to LEGALOS_PUBLIC_URL, keeping the path and query. Only GET/HEAD are
 * redirected so an in-flight form post is never turned into a GET.
 */
export function proxy(req: NextRequest) {
  const canonical = publicUrl();
  if (!canonical || (req.method !== 'GET' && req.method !== 'HEAD')) return NextResponse.next();
  const host = (req.headers.get('host') ?? '').toLowerCase();
  if (!host || host === canonical.host || host.startsWith('127.0.0.1') || host.startsWith('localhost')) {
    return NextResponse.next();
  }
  const target = new URL(req.nextUrl.pathname + req.nextUrl.search, canonical);
  return NextResponse.redirect(target, 308);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
