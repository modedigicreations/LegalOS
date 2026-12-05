'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { useSession, type SessionMode } from '@/lib/client/session';
import { Loading } from './ui';

const NAV: Record<SessionMode, Array<{ href: string; label: string }>> = {
  WORKSPACE: [
    { href: '/workspace', label: 'Dashboard' },
    { href: '/workspace/matters', label: 'Matters' },
    { href: '/workspace/deadlines', label: 'Deadlines' },
    { href: '/workspace/contracts', label: 'Contracts' },
    { href: '/workspace/team', label: 'Team' },
    { href: '/workspace/account', label: 'Security' },
  ],
  PORTAL: [
    { href: '/portal', label: 'My matters' },
    { href: '/portal/account', label: 'Account' },
  ],
};

export function Shell({ mode, children }: { mode: SessionMode; children: ReactNode }) {
  const { status, profile, logout } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (status === 'anonymous') router.replace(`/login${mode === 'PORTAL' ? '?mode=portal' : ''}`);
    else if (status === 'authenticated' && profile && profile.mode !== mode) {
      router.replace(profile.mode === 'PORTAL' ? '/portal' : '/workspace');
    }
  }, [status, profile, mode, router]);

  if (status !== 'authenticated' || !profile || profile.mode !== mode) {
    return (
      <main id="main" className="page">
        <Loading />
      </main>
    );
  }

  const home = mode === 'PORTAL' ? '/portal' : '/workspace';
  const isCurrent = (href: string) =>
    href === home ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);

  return (
    <>
      <header className="topbar">
        <div className="shell-inner">
          <Link href={home} className="brand">
            LegalOS
            <small>{mode === 'PORTAL' ? 'Client portal' : profile.tenant?.name ?? 'Workspace'}</small>
          </Link>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={async () => {
              await logout();
              router.replace('/login');
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <nav className="navbar" aria-label="Main">
        <ul>
          {NAV[mode].map((item) => (
            <li key={item.href}>
              <Link href={item.href} aria-current={isCurrent(item.href) ? 'page' : undefined}>
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" className="page">
        {children}
      </main>
    </>
  );
}
