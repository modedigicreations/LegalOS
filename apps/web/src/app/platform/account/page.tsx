'use client';

import { Loading, Notice, useApiQuery } from '@/components/ui';
import { PlatformMfaCard, PlatformPasswordCard, type PlatformMe } from '@/components/PlatformSecurity';

export default function PlatformAccountPage() {
  const { data: me, error, reload } = useApiQuery<PlatformMe>('platform/me');
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!me) return <Loading />;
  return (
    <>
      <h1>Security</h1>
      <p>
        Signed in as <strong>{me.email}</strong>. Two-step sign-in is {me.mfaEnabled ? 'on' : 'off'}.
      </p>
      {!me.mfaEnabled && !me.mustChangePassword ? <PlatformMfaCard onEnabled={() => void reload()} /> : null}
      <PlatformPasswordCard forced={me.mustChangePassword} />
    </>
  );
}
