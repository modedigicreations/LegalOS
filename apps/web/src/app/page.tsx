'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/client/session';
import { Loading } from '@/components/ui';

export default function Home() {
  const { status, profile } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (status === 'anonymous') router.replace('/login');
    if (status === 'authenticated') router.replace(profile?.mode === 'PORTAL' ? '/portal' : '/workspace');
  }, [status, profile, router]);
  return (
    <main id="main" className="page">
      <Loading />
    </main>
  );
}
