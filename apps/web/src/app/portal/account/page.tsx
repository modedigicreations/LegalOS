'use client';

import { useSession } from '@/lib/client/session';
import { PasswordForm } from '@/components/PasswordForm';

export default function PortalAccount() {
  const { profile } = useSession();
  return (
    <>
      <div className="page-head">
        <div>
          <h1 id="main-heading">Account</h1>
          <p>{profile?.user.email}</p>
        </div>
      </div>
      <section className="card" style={{ maxInlineSize: '32rem' }}>
        <h2>Change password</h2>
        <PasswordForm path="auth/portal/password/change" />
      </section>
    </>
  );
}
