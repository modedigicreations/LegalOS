'use client';

import { useState } from 'react';
import { useSession } from '@/lib/client/session';
import { ActionStatus, Check, Empty, Field, Loading, Notice, formatDate, useAction, useApiQuery } from '@/components/ui';
import { PlatformMfaCard, PlatformPasswordCard, type PlatformMe } from '@/components/PlatformSecurity';

type Audience = 'ALL' | 'STAFF' | 'CLIENTS';
interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  audience: Audience;
  sendEmail: boolean;
  status: 'SENDING' | 'SENT' | 'WITHDRAWN';
  emailedCount: number;
  emailFailedCount: number;
  dismissedCount: number;
  createdBy: string;
  createdAt: string;
  withdrawnAt: string | null;
  bannerUntil: string;
}
interface AnnouncementList {
  emailAvailable: boolean;
  audienceCounts: Record<Audience, number>;
  items: AnnouncementRow[];
}

const AUDIENCE_LABEL: Record<Audience, string> = {
  ALL: 'Everyone (firm staff and portal clients)',
  STAFF: 'Firm and business staff',
  CLIENTS: 'Portal clients',
};

function CodeField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Authenticator code">
      <input
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="\d{6}"
        maxLength={6}
        required
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
      />
    </Field>
  );
}

function PostForm({ data, onPosted }: { data: AnnouncementList; onPosted: (m: string) => void }) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [audience, setAudience] = useState<Audience>('ALL');
  const [sendEmail, setSendEmail] = useState(false);
  const [code, setCode] = useState('');
  const action = useAction();
  const count = data.audienceCounts[audience] ?? 0;
  return (
    <form
      className="card"
      aria-labelledby="post-h"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api('platform/announcements', { body: { title, body, audience, sendEmail, totpCode: code } });
          setTitle('');
          setBody('');
          setSendEmail(false);
          setCode('');
          onPosted(
            `Posted to ${count} ${count === 1 ? 'person' : 'people'}. It shows after they sign in${sendEmail ? ', and emails are going out now' : ''}.`,
          );
        });
      }}
    >
      <h2 id="post-h">Post an announcement</h2>
      <p className="hint">
        Shows as a banner after sign-in for 30 days, until each person dismisses it. Plain text; leave a blank line
        between paragraphs.
      </p>
      <ActionStatus error={action.error} message={null} />
      <Field label="Title">
        <input required minLength={3} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Message" hint={`${body.length}/2000`}>
        <textarea required minLength={10} maxLength={2000} rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
      <Field label="Send to">
        <select value={audience} onChange={(e) => setAudience(e.target.value as Audience)}>
          {(Object.keys(AUDIENCE_LABEL) as Audience[]).map((a) => (
            <option key={a} value={a}>
              {AUDIENCE_LABEL[a]} ({data.audienceCounts[a] ?? 0})
            </option>
          ))}
        </select>
      </Field>
      <Check
        label={data.emailAvailable ? 'Also send by email' : 'Also send by email (email is not set up on the API)'}
        checked={sendEmail}
        disabled={!data.emailAvailable}
        onChange={setSendEmail}
      />
      <CodeField value={code} onChange={setCode} />
      <button className="btn" disabled={action.busy || !count}>
        {action.busy ? 'Posting…' : `Post to ${count} ${count === 1 ? 'person' : 'people'}`}
      </button>
      {sendEmail ? <p className="hint">Emails can&apos;t be recalled once sent.</p> : null}
    </form>
  );
}

function WithdrawForm({ row, onDone }: { row: AnnouncementRow; onDone: (m: string) => void }) {
  const { api } = useSession();
  const [code, setCode] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await api(`platform/announcements/${row.id}/withdraw`, { body: { totpCode: code } });
          onDone(`“${row.title}” was withdrawn. It no longer shows to anyone.`);
        });
      }}
    >
      <ActionStatus error={action.error} message={null} />
      <CodeField value={code} onChange={setCode} />
      <button className="btn btn-danger" disabled={action.busy}>
        Withdraw announcement
      </button>
    </form>
  );
}

function Announcements() {
  const { data, error, loading, reload } = useApiQuery<AnnouncementList>('platform/announcements');
  const [message, setMessage] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!data) return loading ? <Loading /> : null;
  return (
    <>
      {message ? <Notice tone="ok">{message}</Notice> : null}
      <PostForm
        data={data}
        onPosted={(m) => {
          setMessage(m);
          void reload();
        }}
      />
      <h2>Recent announcements</h2>
      {data.items.length === 0 ? <Empty>Nothing posted yet.</Empty> : null}
      {data.items.map((a) => (
        <section key={a.id} className="card" aria-label={a.title}>
          <div className="card-head">
            <h3>{a.title}</h3>
            <span className={`badge ${a.status === 'WITHDRAWN' ? 'badge-danger' : 'badge-ok'}`}>
              {a.status === 'SENDING' ? 'Emailing' : a.status === 'SENT' ? 'Live' : 'Withdrawn'}
            </span>
          </div>
          <p style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{a.body}</p>
          <p className="hint">
            {AUDIENCE_LABEL[a.audience]} · by {a.createdBy} · {formatDate(a.createdAt, true)} · dismissed by {a.dismissedCount}
            {a.sendEmail ? ` · emailed ${a.emailedCount}${a.emailFailedCount ? `, ${a.emailFailedCount} failed` : ''}` : ''}
            {a.withdrawnAt ? ` · withdrawn ${formatDate(a.withdrawnAt, true)}` : ` · banner until ${formatDate(a.bannerUntil)}`}
          </p>
          {a.status !== 'WITHDRAWN' ? (
            openId === a.id ? (
              <>
                <WithdrawForm
                  row={a}
                  onDone={(m) => {
                    setMessage(m);
                    setOpenId(null);
                    void reload();
                  }}
                />
                <button type="button" className="btn btn-secondary" onClick={() => setOpenId(null)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                aria-label={`Withdraw ${a.title}`}
                onClick={() => {
                  setMessage(null);
                  setOpenId(a.id);
                }}
              >
                Withdraw…
              </button>
            )
          ) : null}
        </section>
      ))}
    </>
  );
}

export default function PlatformAnnouncementsPage() {
  const { data: me, error, reload } = useApiQuery<PlatformMe>('platform/me');
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!me) return <Loading />;
  return (
    <>
      <h1>Announcements</h1>
      {me.mustChangePassword ? (
        <PlatformPasswordCard forced />
      ) : !me.mfaEnabled ? (
        <PlatformMfaCard onEnabled={() => void reload()} />
      ) : (
        <Announcements />
      )}
    </>
  );
}
