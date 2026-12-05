'use client';

import Link from 'next/link';
import { homeFor, useSession } from '@/lib/client/session';

/** Header actions: sign-in links, or a way back in for a signed-in user. */
export function LandingNav() {
  const { status, profile } = useSession();
  if (status === 'authenticated' && profile) {
    return (
      <Link className="btn" href={homeFor(profile.mode)}>
        Open LegalOS
      </Link>
    );
  }
  return (
    <>
      <Link className="lp-signin" href="/login">
        Sign in
      </Link>
      <Link className="btn" href="/register">
        Create workspace
      </Link>
    </>
  );
}
