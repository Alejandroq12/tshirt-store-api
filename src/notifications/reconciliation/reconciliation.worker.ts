import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import { PaymentLinkAvailabilityService } from '../../payments/services/payment-link-availability.service';
import { StripeWebhookService } from '../../payments/services/stripe-webhook.service';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../queue/job-failure';
import { CancellationAlertProducer } from '../cancellation-alert/cancellation-alert.producer';
import { PaymentLinkSyncProducer } from '../payment-link-sync/payment-link-sync.producer';
import { PaymentRefundProducer } from '../payment-refund/payment-refund.producer';
import { RefundEmailProducer } from '../refund-email/refund-email.producer';
import { ReviewAlertProducer } from '../review-alert/review-alert.producer';
import { ReconciliationProducer } from './reconciliation.producer';
import {
  PROCESS_STRIPE_EVENT_JOB,
  RECONCILIATION_QUEUE,
  SCAN_PENDING_JOB,
  type StripeReconciliationJob,
} from './reconciliation.queue';
import { StockNotificationProducer } from '../delivery/stock-notification.producer';

export const SCAN_PAGE_SIZE = 100;

interface PendingRow {
  id: string;
}

@Injectable()
@Processor(RECONCILIATION_QUEUE, { concurrency: 1 })
export class ReconciliationWorker extends WorkerHost {
  private readonly logger = new Logger(ReconciliationWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhooks: StripeWebhookService,
    private readonly reconciliation: ReconciliationProducer,
    private readonly notifications: StockNotificationProducer,
    private readonly linkAvailability: PaymentLinkAvailabilityService,
    private readonly linkSync: PaymentLinkSyncProducer,
    private readonly refunds: PaymentRefundProducer,
    private readonly refundEmails: RefundEmailProducer,
    private readonly reviewAlerts: ReviewAlertProducer,
    private readonly cancellationAlerts: CancellationAlertProducer,
  ) {
    super();
  }

  async process(job: Job<StripeReconciliationJob>): Promise<void> {
    if (job.name === PROCESS_STRIPE_EVENT_JOB) {
      await this.webhooks.process(job.data.eventId);
      return;
    }
    if (job.name === SCAN_PENDING_JOB) {
      await this.scanPending();
      return;
    }

    throw new Error(`Unsupported reconciliation job: ${job.name}`);
  }

  private async scanPending(): Promise<void> {
    const pendingStripeEvents = await this.claimAll(
      (after) =>
        this.stripeEventPage(
          Prisma.sql`processed_at IS NULL
              AND review_required_at IS NULL`,
          after,
        ),
      (ids) => this.reconciliation.enqueueStripeEvents(ids),
    );
    const pendingStockNotifications = await this.claimAll(
      (after) =>
        this.prisma.$queryRaw<PendingRow[]>(
          Prisma.sql`
            SELECT id
            FROM stock_notifications
            WHERE sent_at IS NULL
              AND dropped_at IS NULL
            ${after === null ? Prisma.empty : Prisma.sql`AND id > ${after}::uuid`}
            ORDER BY id
            LIMIT ${SCAN_PAGE_SIZE}
            FOR UPDATE SKIP LOCKED
          `,
        ),
      (ids) => this.notifications.enqueue(ids),
    );
    const outOfSyncPaymentLinks = await this.claimAll(
      (after) => this.linkAvailability.outOfSyncPage(after, SCAN_PAGE_SIZE),
      (ids) => this.linkSync.enqueue(ids),
    );
    // A refund recorded by a committed webhook whose job was never enqueued,
    // or used up its attempts while Stripe was down.
    const unfinishedRefunds = await this.claimAll(
      (after) =>
        this.stripeEventPage(
          Prisma.sql`refund_payment_intent_id IS NOT NULL
              AND refunded_at IS NULL
              AND review_required_at IS NULL`,
          after,
        ),
      (ids) => this.refunds.enqueue(ids),
    );
    const unsentRefundEmails = await this.claimAll(
      (after) =>
        this.stripeEventPage(
          Prisma.sql`refunded_at IS NOT NULL
              AND refund_email_settled_at IS NULL
              AND review_required_at IS NULL`,
          after,
        ),
      (ids) => this.refundEmails.enqueue(ids),
    );
    const unsentReviewAlerts = await this.claimAll(
      (after) =>
        this.stripeEventPage(
          Prisma.sql`review_required_at IS NOT NULL
              AND review_alert_settled_at IS NULL
              AND review_settled_at IS NULL`,
          after,
        ),
      (ids) => this.reviewAlerts.enqueue(ids),
    );
    // Once a day each. Stripe cancels a pending refund after 45 days, so one
    // that held for 46 is final: https://docs.stripe.com/refunds
    const refundsToCheck = await this.claimAll(
      (after) =>
        this.stripeEventPage(
          Prisma.sql`stripe_refund_id IS NOT NULL
              AND review_required_at IS NULL
              AND refunded_at > now() - INTERVAL '46 days'
              AND COALESCE(refund_checked_at, refunded_at) < now() - INTERVAL '1 day'`,
          after,
        ),
      (ids) => this.refunds.enqueueChecks(ids),
    );
    const unsentCancellationAlerts = await this.claimAll(
      (after) =>
        this.prisma.$queryRaw<PendingRow[]>(
          Prisma.sql`
            SELECT id
            FROM orders
            WHERE cancellation_alert_due_at IS NOT NULL
            ${after === null ? Prisma.empty : Prisma.sql`AND id > ${after}::uuid`}
            ORDER BY id
            LIMIT ${SCAN_PAGE_SIZE}
            FOR UPDATE SKIP LOCKED
          `,
        ),
      (ids) => this.cancellationAlerts.enqueue(ids),
    );

    // The scan runs every 30 s; an idle one would log 2,880 lines a day.
    if (
      pendingStripeEvents > 0 ||
      pendingStockNotifications > 0 ||
      outOfSyncPaymentLinks > 0 ||
      unfinishedRefunds > 0 ||
      unsentRefundEmails > 0 ||
      unsentReviewAlerts > 0 ||
      refundsToCheck > 0 ||
      unsentCancellationAlerts > 0
    ) {
      this.logger.log(
        {
          pendingStripeEvents,
          pendingStockNotifications,
          outOfSyncPaymentLinks,
          unfinishedRefunds,
          unsentRefundEmails,
          unsentReviewAlerts,
          refundsToCheck,
          unsentCancellationAlerts,
        },
        'reconciliation scan completed',
      );
    }
  }

  // Oldest first. The condition is SQL written in this file, never input.
  private stripeEventPage(
    condition: Prisma.Sql,
    after: string | null,
  ): Promise<PendingRow[]> {
    return this.prisma.$queryRaw<PendingRow[]>(
      Prisma.sql`
        SELECT id
        FROM stripe_webhook_events
        WHERE ${condition}
        ${
          after === null
            ? Prisma.empty
            : Prisma.sql`AND (created_at, id) > (
                SELECT created_at, id
                FROM stripe_webhook_events
                WHERE id = ${after}::uuid
              )`
        }
        ORDER BY created_at, id
        LIMIT ${SCAN_PAGE_SIZE}
        FOR UPDATE SKIP LOCKED
      `,
    );
  }

  /**
   * Pages through every pending row by keyset. Rows that keep failing stay
   * pending, so a scan limited to the first page would fill it with them and
   * never reach newer rows. A short page means no unlocked row is left.
   */
  private async claimAll(
    claimPage: (after: string | null) => Promise<PendingRow[]>,
    enqueue: (ids: string[]) => Promise<void>,
  ): Promise<number> {
    let after: string | null = null;
    let claimed = 0;

    for (;;) {
      const page = await claimPage(after);
      await enqueue(page.map(({ id }) => id));
      claimed += page.length;

      if (page.length < SCAN_PAGE_SIZE) return claimed;
      after = page[page.length - 1].id;
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<StripeReconciliationJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'reconciliation job failed');
  }

  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'reconciliation worker error',
    );
  }
}
