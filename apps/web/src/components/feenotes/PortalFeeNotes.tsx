'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { useSession } from '@/lib/client/session';
import { ActionStatus, formatMoney, useAction, useApiQuery } from '@/components/ui';
import { day, feeNoteBadge, type FeeNoteView } from './FeeNoteDocument';

interface PortalNotes {
  onlinePayment: boolean;
  notes: FeeNoteView[];
}

/** The client's fee notes on one matter, with online payment when the firm has connected Paystack. */
export function PortalFeeNotes({ matterId }: { matterId: string }) {
  const { api } = useSession();
  const { data, reload } = useApiQuery<PortalNotes>(`portal/matters/${matterId}/fee-notes`);
  const pay = useAction({ persist: true });
  const checked = useRef(false);

  // Coming back from Paystack: confirm the payment straight away rather than wait for the webhook.
  useEffect(() => {
    if (checked.current || typeof window === 'undefined') return;
    const q = new URLSearchParams(window.location.search);
    const reference = q.get('reference') ?? q.get('trxref');
    if (q.get('paystack') !== '1' || !reference) return;
    checked.current = true;
    window.history.replaceState(null, '', window.location.pathname);
    void pay.run(async () => {
      const r = await api<{ status: string }>(`portal/matters/${matterId}/paystack/verify`, { body: { reference } });
      await reload();
      if (r.status === 'SUCCESS') return 'Thank you. Your payment has been received and recorded.';
      if (r.status === 'FAILED') throw new Error('The payment did not go through. You have not been charged.');
      return 'Your payment is still being confirmed. This page will show it once Paystack confirms it.';
    });
  }, [api, matterId, pay, reload]);

  if (!data?.notes.length) return null;
  return (
    <section className="card" aria-labelledby="fee-notes-h">
      <h2 id="fee-notes-h">Fee notes</h2>
      <ActionStatus error={pay.error} message={pay.message} />
      <ul className="list" data-testid="portal-fee-notes">
        {data.notes.map((n) => {
          const open = n.status !== 'PAID' && n.status !== 'CANCELLED' && n.cashOutstandingMinor > 0;
          return (
            <li key={n.id}>
              <div className="main">
                <div className="title">
                  <Link href={`/portal/matters/${matterId}/fee-notes/${n.id}`}>{n.number}</Link> ·{' '}
                  {formatMoney(n.totalMinor, n.currency)}
                </div>
                <div className="meta">
                  Issued {day(n.issueDate)} · due {day(n.dueDate)}
                  {open ? ` · to pay ${formatMoney(n.cashOutstandingMinor, n.currency)}` : ''}
                </div>
              </div>
              <div className="money-row">
                {feeNoteBadge(n)}
                {open && data.onlinePayment ? (
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={pay.busy}
                    onClick={() =>
                      void pay.run(async () => {
                        const r = await api<{ authorizationUrl: string }>(
                          `portal/matters/${matterId}/fee-notes/${n.id}/pay`,
                          { body: {} },
                        );
                        window.location.assign(r.authorizationUrl);
                        return 'Taking you to Paystack…';
                      })
                    }
                  >
                    Pay online
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
