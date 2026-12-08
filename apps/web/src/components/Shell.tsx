'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { homeFor, useSession, type SessionMode } from '@/lib/client/session';
import { AnnouncementBanner } from './AnnouncementBanner';
import { FlashArea, Loading, useApiQuery } from './ui';

const NAV: Record<SessionMode, Array<{ href: string; label: string }>> = {
  WORKSPACE: [
    { href: '/workspace', label: 'Dashboard' },
    { href: '/workspace/matters', label: 'Matters' },
    { href: '/workspace/court', label: 'Court diary' },
    { href: '/workspace/evidence', label: 'Evidence & bundles' },
    { href: '/workspace/signatures', label: 'Signatures' },
    { href: '/workspace/property', label: 'Completions' },
    { href: '/workspace/cac', label: 'Company secretarial' },
    { href: '/workspace/deadlines', label: 'Deadlines' },
    { href: '/workspace/fee-notes', label: 'Fee notes' },
    { href: '/workspace/client-money', label: 'Client money' },
    { href: '/workspace/contracts', label: 'Contracts' },
    { href: '/workspace/compliance', label: 'Compliance' },
    { href: '/workspace/team', label: 'Team' },
    { href: '/workspace/account', label: 'Security' },
  ],
  PORTAL: [
    { href: '/portal', label: 'My matters' },
    { href: '/portal/signatures', label: 'To sign' },
    { href: '/portal/account', label: 'Account' },
  ],
  PLATFORM: [
    { href: '/platform', label: 'Workspaces' },
    { href: '/platform/announcements', label: 'Announcements' },
    { href: '/platform/account', label: 'Security' },
  ],
};

const LOGIN_FOR: Record<SessionMode, string> = {
  WORKSPACE: '/login',
  PORTAL: '/login?mode=portal',
  PLATFORM: '/login?mode=platform',
};

interface MyWorkspaces {
  currentTenantId: string;
  workspaces: Array<{ id: string; name: string; staffRole: string; suspended: boolean }>;
}

/** Lets staff who belong to several workspaces move between them. */
function WorkspaceSwitcher() {
  const { switchWorkspace } = useSession();
  const router = useRouter();
  const { data } = useApiQuery<MyWorkspaces>('auth/workspaces');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data || data.workspaces.length < 2) return null;
  return (
    <div className="switcher">
      <label htmlFor="workspace-switcher" className="visually-hidden">
        Switch workspace
      </label>
      <select
        id="workspace-switcher"
        value={data.currentTenantId}
        disabled={busy}
        onChange={async (e) => {
          const id = e.target.value;
          setBusy(true);
          setError(null);
          try {
            await switchWorkspace(id);
            router.replace('/workspace');
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        {data.workspaces.map((w) => (
          <option key={w.id} value={w.id} disabled={w.suspended && w.id !== data.currentTenantId}>
            {w.name}
            {w.suspended ? ' (suspended)' : ''}
          </option>
        ))}
      </select>
      {error ? (
        <span role="alert" className="switcher-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Main menu. On wide screens every link shows, wrapping onto a second row if
 * needed. On phones it scrolls sideways: the current page is scrolled into
 * view, and a fade at the edge shows when more links are off-screen.
 */
function NavBar({
  items,
  isCurrent,
  pathname,
}: {
  items: Array<{ href: string; label: string }>;
  isCurrent: (href: string) => boolean;
  pathname: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setEdges({ left: el.scrollLeft > 4, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 });
  }, []);
  useEffect(() => {
    const el = ref.current;
    const current = el?.querySelector<HTMLElement>('a[aria-current="page"]');
    if (el && current && el.scrollWidth > el.clientWidth) {
      el.scrollLeft = current.offsetLeft - (el.clientWidth - current.offsetWidth) / 2;
    }
    measure();
  }, [pathname, measure]);
  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);
  return (
    <nav
      ref={ref}
      className="navbar"
      aria-label="Main"
      data-more-left={edges.left || undefined}
      data-more-right={edges.right || undefined}
      onScroll={measure}
    >
      <ul>
        {items.map((item) => (
          <li key={item.href}>
            <Link href={item.href} aria-current={isCurrent(item.href) ? 'page' : undefined}>
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function Shell({ mode, children }: { mode: SessionMode; children: ReactNode }) {
  const { status, profile, logout } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (status === 'anonymous') router.replace(LOGIN_FOR[mode]);
    else if (status === 'authenticated' && profile && profile.mode !== mode) {
      router.replace(homeFor(profile.mode));
    }
  }, [status, profile, mode, router]);

  if (status !== 'authenticated' || !profile || profile.mode !== mode) {
    return (
      <main id="main" className="page">
        <Loading />
      </main>
    );
  }

  const home = homeFor(mode);
  const isCurrent = (href: string) =>
    href === home ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);

  return (
    <>
      <header className="topbar">
        <div className="shell-inner">
          <Link href={home} className="brand">
            LegalOS
            <small>
              {mode === 'PORTAL'
                ? 'Client portal'
                : mode === 'PLATFORM'
                  ? 'Platform admin'
                  : profile.tenant?.name ?? 'Workspace'}
            </small>
          </Link>
          {mode === 'WORKSPACE' ? <WorkspaceSwitcher key={profile.tenant?.id} /> : null}
          <button
            type="button"
            className="btn btn-ghost"
            onClick={async () => {
              await logout();
              router.replace(LOGIN_FOR[mode]);
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <NavBar items={NAV[mode]} isCurrent={isCurrent} pathname={pathname} />
      {/* Keyed by workspace so a switch remounts the page and reloads its data. */}
      <FlashArea resetKey={pathname}>
        <main id="main" className="page" key={profile.tenant?.id ?? mode}>
          {mode === 'WORKSPACE' || mode === 'PORTAL' ? <AnnouncementBanner mode={mode} /> : null}
          {children}
        </main>
      </FlashArea>
    </>
  );
}
