'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Field, useAction } from './ui';

export function PasswordForm({ path }: { path: string }) {
  const { api, logout, profile } = useSession();
  const router = useRouter();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          if (next !== confirm) throw new Error('The new passwords do not match.');
          await api(path, { body: { currentPassword: current, newPassword: next } });
          const mode = profile?.mode;
          await logout().catch(() => undefined);
          router.replace(mode === 'PLATFORM' ? '/login?mode=platform' : mode === 'PORTAL' ? '/login?mode=portal' : '/login');
        });
      }}
    >
      <ActionStatus error={action.error} message={action.message} />
      <Field label="Current password">
        <input type="password" required autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      </Field>
      <Field label="New password" hint="12+ characters">
        <input type="password" required minLength={12} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
      </Field>
      <Field label="Repeat new password">
        <input type="password" required minLength={12} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </Field>
      <p className="hint">You&apos;ll be signed out everywhere and asked to sign in again.</p>
      <button className="btn" disabled={action.busy}>
        Change password
      </button>
    </form>
  );
}
