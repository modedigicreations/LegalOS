'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { homeFor, useSession } from '@/lib/client/session';
import { Loading } from '@/components/ui';

export default function Home() {
  const { status, profile } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (status === 'anonymous') router.replace('/login');
    if (status === 'authenticated') router.replace(homeFor(profile?.mode));
  }, [status, profile, router]);
  return (
    <main id="main" className="page">
      <Loading />
    </main>
  );
}
