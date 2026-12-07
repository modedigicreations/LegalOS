import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { withPlatformContext } from '@legalos/db';
import {
  CurrentPortalUser,
  CurrentWorkspaceUser,
  DbService,
  InfrastructureService,
  PortalOnly,
  RateLimiterService,
  type PlatformClaims,
  type PortalClaims,
  type WorkspaceClaims,
} from '../security/security.module.js';
import { publicWebUrl } from '../account/account.module.js';

/**
 * Platform announcements: a platform administrator posts a notice to firm
 * staff, portal clients or both. It shows as a banner after sign-in (for 30
 * days, until dismissed or withdrawn) and can also be emailed. Email goes out
 * in the background, one recipient at a time in user-id order; the position is
 * saved after each batch so a restart resumes without emailing anyone twice.
 */

const PostSchema = z.object({
  title: z.string().transform((s) => s.replace(/\s+/g, ' ').trim()).pipe(z.string().min(3).max(120)),
  body: z
    .string()
    .transform((s) => s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim())
    .pipe(z.string().min(10).max(2000)),
  audience: z.enum(['ALL', 'STAFF', 'CLIENTS']),
  sendEmail: z.boolean().optional().default(false),
  totpCode: z.string().regex(/^\d{6}$/),
});
const WithdrawSchema = z.object({ totpCode: z.string().regex(/^\d{6}$/) });

const BANNER_DAYS = 30;
const EMAIL_PAGE = 200;
const EMAIL_PAUSE_MS = Number(process.env.ANNOUNCEMENT_EMAIL_PAUSE_MS ?? 550);

type AnnouncementRow = {
  id: string;
  title: string;
  body: string;
  audience: 'ALL' | 'STAFF' | 'CLIENTS';
  send_email: boolean;
  status: 'SENDING' | 'SENT' | 'WITHDRAWN';
  created_by_user_id: string;
  emailed_count: number;
  email_failed_count: number;
  delivery_cursor: string | null;
  created_at: Date;
  sent_at: Date | null;
  withdrawn_at: Date | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class AnnouncementsService {
  private readonly logger = new Logger('Announcements');
  private readonly running = new Map<string, Promise<void>>();
  private lastResumeCheck = 0;

  constructor(
    private readonly db: DbService,
    private readonly infra: InfrastructureService,
    private readonly rateLimiter: RateLimiterService,
  ) {}

  // ─── Delivery ──────────────────────────────────────────────────────────

  /** Wait for background email deliveries (tests, shutdown). */
  async flush(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()]);
  }

  private start(id: string) {
    if (this.running.has(id)) return;
    const p = this.deliver(id)
      .catch((err) => this.logger.error(`Delivery failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.running.delete(id));
    this.running.set(id, p);
  }

  /** Resume email deliveries a restart interrupted (throttled; called on banner reads). */
  resumeStalled(): void {
    if (Date.now() - this.lastResumeCheck < 60_000) return;
    this.lastResumeCheck = Date.now();
    void this.db.pool
      .query<{ id: string }>("SELECT id FROM platform_announcements WHERE status = 'SENDING' LIMIT 5")
      .then((r) => r.rows.forEach((row) => this.start(row.id)))
      .catch((err) => this.logger.error(`Resume check failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  private async deliver(id: string): Promise<void> {
    for (;;) {
      const res = await this.db.pool.query<AnnouncementRow>('SELECT * FROM platform_announcements WHERE id = $1', [id]);
      const a = res.rows[0];
      if (!a || a.status !== 'SENDING') return;
      if (!this.infra.notifications.isConfigured('EMAIL')) {
        this.logger.warn('Announcement email paused: no email provider configured.');
        return;
      }
      const recipients = await withPlatformContext(this.db.pool, a.created_by_user_id, async (c) => {
        const r = await c.query<{ user_id: string; email: string; full_name: string }>(
          'SELECT * FROM platform_announcement_recipients($1, $2, $3)',
          [a.audience, a.delivery_cursor, EMAIL_PAGE],
        );
        return r.rows;
      });
      if (!recipients.length) {
        await this.db.pool.query(
          "UPDATE platform_announcements SET status = 'SENT', sent_at = now() WHERE id = $1 AND status = 'SENDING'",
          [id],
        );
        return;
      }
      let sent = 0;
      let failed = 0;
      let done = 0;
      let stopped = false;
      for (const r of recipients) {
        // A withdrawal stops the run within a few emails, not at the end of the page.
        if (done > 0 && done % 10 === 0) {
          const st = await this.db.pool.query<{ status: string }>('SELECT status FROM platform_announcements WHERE id = $1', [id]);
          if (st.rows[0]?.status !== 'SENDING') {
            stopped = true;
            break;
          }
        }
        done++;
        const firstName = r.full_name.trim().split(/\s+/)[0] || 'there';
        try {
          await this.infra.notifications.dispatch({
            channel: 'EMAIL',
            to: r.email,
            subject: a.title,
            body: [`Hi ${firstName},`, a.body, `${publicWebUrl()}/login`, 'This is a service announcement from LegalOS.'].join('\n\n'),
            idempotencyKey: `ann-${a.id}-${r.user_id}`,
          });
          sent++;
        } catch (err) {
          failed++;
          this.logger.warn(`Announcement email failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (EMAIL_PAUSE_MS > 0) await sleep(EMAIL_PAUSE_MS);
      }
      await this.db.pool.query(
        `UPDATE platform_announcements
            SET delivery_cursor = $2, emailed_count = emailed_count + $3, email_failed_count = email_failed_count + $4
          WHERE id = $1`,
        [id, recipients[done - 1]!.user_id, sent, failed],
      );
      if (stopped) return;
    }
  }

  // ─── Platform admin ────────────────────────────────────────────────────

  async list(actor: PlatformClaims) {
    const [items, counts] = await Promise.all([
      this.db.pool.query<AnnouncementRow & { created_by: string; dismissed: number }>(
        `SELECT a.*, u.full_name AS created_by,
                (SELECT count(*)::int FROM platform_announcement_dismissals d WHERE d.announcement_id = a.id) AS dismissed
           FROM platform_announcements a JOIN users u ON u.id = a.created_by_user_id
          ORDER BY a.created_at DESC LIMIT 25`,
      ),
      withPlatformContext(this.db.pool, actor.sub, async (c) => {
        const r = await c.query<{ staff: number; clients: number; everyone: number }>(
          'SELECT * FROM platform_announcement_audience_counts()',
        );
        return r.rows[0]!;
      }),
    ]);
    return {
      emailAvailable: this.infra.notifications.isConfigured('EMAIL'),
      audienceCounts: { STAFF: counts.staff, CLIENTS: counts.clients, ALL: counts.everyone },
      items: items.rows.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body,
        audience: a.audience,
        sendEmail: a.send_email,
        status: a.status,
        emailedCount: a.emailed_count,
        emailFailedCount: a.email_failed_count,
        dismissedCount: a.dismissed,
        createdBy: a.created_by,
        createdAt: a.created_at.toISOString(),
        sentAt: a.sent_at?.toISOString() ?? null,
        withdrawnAt: a.withdrawn_at?.toISOString() ?? null,
        bannerUntil: new Date(a.created_at.getTime() + BANNER_DAYS * 86_400_000).toISOString(),
      })),
    };
  }

  async post(actor: PlatformClaims, body: unknown, verifyTotp: (userId: string, code: string) => Promise<void>) {
    const parsed = PostSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    this.rateLimiter.assertWithinLimit({ key: `announce:${actor.sub}`, maxRequests: 10, windowMs: 60 * 60_000 });
    const input = parsed.data;
    if (input.sendEmail && !this.infra.notifications.isConfigured('EMAIL')) {
      throw new BadRequestException('Email is not set up on the API (RESEND_API_KEY and EMAIL_FROM). Untick email or set it up first.');
    }
    await verifyTotp(actor.sub, input.totpCode);
    const dup = await this.db.pool.query(
      `SELECT 1 FROM platform_announcements
        WHERE title = $1 AND body = $2 AND audience = $3 AND status <> 'WITHDRAWN'
          AND created_at > now() - interval '10 minutes'`,
      [input.title, input.body, input.audience],
    );
    if (dup.rowCount) throw new BadRequestException('This announcement was already posted a moment ago.');
    const ins = await this.db.pool.query<{ id: string }>(
      `INSERT INTO platform_announcements (title, body, audience, send_email, status, created_by_user_id, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 THEN NULL ELSE now() END) RETURNING id`,
      [input.title, input.body, input.audience, input.sendEmail, input.sendEmail ? 'SENDING' : 'SENT', actor.sub],
    );
    const id = ins.rows[0]!.id;
    this.logger.log(`Announcement ${id} posted to ${input.audience}${input.sendEmail ? ' with email' : ''}.`);
    if (input.sendEmail) this.start(id);
    return { id, audience: input.audience, sendEmail: input.sendEmail };
  }

  async withdraw(actor: PlatformClaims, id: string, body: unknown, verifyTotp: (userId: string, code: string) => Promise<void>) {
    const parsed = WithdrawSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    await verifyTotp(actor.sub, parsed.data.totpCode);
    const res = await this.db.pool.query(
      `UPDATE platform_announcements SET status = 'WITHDRAWN', withdrawn_at = now(), withdrawn_by_user_id = $2
        WHERE id = $1 AND status <> 'WITHDRAWN'`,
      [id, actor.sub],
    );
    if (!res.rowCount) {
      const exists = await this.db.pool.query('SELECT 1 FROM platform_announcements WHERE id = $1', [id]);
      if (!exists.rowCount) throw new NotFoundException('Announcement not found.');
      throw new BadRequestException('This announcement was already withdrawn.');
    }
    // Background email stops on its own at its next status check; no need to hold the request.
    return { id, withdrawn: true };
  }

  // ─── Banner for signed-in staff and clients ─────────────────────────────

  async active(userId: string, mode: 'WORKSPACE' | 'PORTAL') {
    this.resumeStalled();
    const audiences = mode === 'WORKSPACE' ? ['ALL', 'STAFF'] : ['ALL', 'CLIENTS'];
    const res = await this.db.pool.query<{ id: string; title: string; body: string; created_at: Date }>(
      `SELECT a.id, a.title, a.body, a.created_at
         FROM platform_announcements a
        WHERE a.status <> 'WITHDRAWN'
          AND a.audience = ANY($2::text[])
          AND a.created_at > now() - make_interval(days => $3)
          AND NOT EXISTS (SELECT 1 FROM platform_announcement_dismissals d WHERE d.announcement_id = a.id AND d.user_id = $1)
        ORDER BY a.created_at DESC
        LIMIT 3`,
      [userId, audiences, BANNER_DAYS],
    );
    return { items: res.rows.map((a) => ({ id: a.id, title: a.title, body: a.body, createdAt: a.created_at.toISOString() })) };
  }

  async dismiss(userId: string, id: string) {
    this.rateLimiter.assertWithinLimit({ key: `announce-dismiss:${userId}`, maxRequests: 60, windowMs: 60_000 });
    const exists = await this.db.pool.query('SELECT 1 FROM platform_announcements WHERE id = $1', [id]);
    if (!exists.rowCount) throw new NotFoundException('Announcement not found.');
    await this.db.pool.query(
      `INSERT INTO platform_announcement_dismissals (announcement_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [id, userId],
    );
    return { dismissed: true };
  }
}

@Controller('api/v1/announcements')
export class WorkspaceAnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  @Get('active')
  active(@CurrentWorkspaceUser() user: WorkspaceClaims) {
    return this.announcements.active(user.sub, 'WORKSPACE');
  }

  @Post(':id/dismiss')
  dismiss(@CurrentWorkspaceUser() user: WorkspaceClaims, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.announcements.dismiss(user.sub, id);
  }
}

@PortalOnly()
@Controller('api/v1/portal/announcements')
export class PortalAnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  @Get('active')
  active(@CurrentPortalUser() user: PortalClaims) {
    return this.announcements.active(user.sub, 'PORTAL');
  }

  @Post(':id/dismiss')
  dismiss(@CurrentPortalUser() user: PortalClaims, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.announcements.dismiss(user.sub, id);
  }
}

