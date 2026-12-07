'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { formatDate, useApiQuery } from './ui';

type Item = { id: string; title: string; body: string; createdAt: string };

/** Notices from the LegalOS team, shown after sign-in until dismissed. */
export function AnnouncementBanner({ mode }: { mode: 'WORKSPACE' | 'PORTAL' }) {
  const base = mode === 'PORTAL' ? 'portal/announcements' : 'announcements';
  const { api } = useSession();
  const { data } = useApiQuery<{ items: Item[] }>(`${base}/active`);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const items = (data?.items ?? []).filter((a) => !hidden.has(a.id));
  if (!items.length) return null;

  return (
    <section className="announcements" aria-label="Announcements from LegalOS">
      {items.map((a) => {
        const long = a.body.length > 280;
        const expanded = open.has(a.id);
        return (
          <article key={a.id} className="announcement" data-testid="announcement">
            <div className="announcement-text">
              <h2>{a.title}</h2>
              <p>{long && !expanded ? `${a.body.slice(0, 280).trimEnd()}…` : a.body}</p>
              <p className="announcement-meta">
                From the LegalOS team · {formatDate(a.createdAt)}
                {long ? (
                  <>
                    {' · '}
                    <button
                      type="button"
                      className="linklike"
                      onClick={() => setOpen((s) => (expanded ? new Set([...s].filter((x) => x !== a.id)) : new Set(s).add(a.id)))}
                    >
                      {expanded ? 'Show less' : 'Read more'}
                    </button>
                  </>
                ) : null}
              </p>
            </div>
            <button
              type="button"
              className="announcement-close"
              aria-label={`Dismiss: ${a.title}`}
              onClick={() => {
                setHidden((s) => new Set(s).add(a.id));
                void api(`${base}/${a.id}/dismiss`, { method: 'POST' }).catch(() => undefined);
              }}
            >
              ×
            </button>
          </article>
        );
      })}
    </section>
  );
}
