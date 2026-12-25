import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { providerErrorLog } from '../../logging/provider-error';
import { isPaymentLinkLive } from '../../payments/services/payment-link-availability.service';
import { StripeClient } from '../../payments/services/stripe.client';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../queue/job-failure';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from '../stock-notification.queue';

@Injectable()
@Processor(PAYMENT_LINK_SYNC_QUEUE, { concurrency: 5 })
export class PaymentLinkSyncWorker extends WorkerHost {
  private readonly logger = new Logger(PaymentLinkSyncWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
  ) {
    super();
  }

  async process(job: Job<PaymentLinkSyncJob>): Promise<void> {
    if (job.name !== SYNC_PAYMENT_LINK_JOB) {
      throw new Error(`Unsupported Payment Link sync job: ${job.name}`);
    }

    // Read again: the product or the stock may have changed since the scan.
    const link = await this.prisma.paymentLink.findUnique({
      where: { id: job.data.paymentLinkId },
      select: {
        id: true,
        stripePaymentLinkId: true,
        stripeActive: true,
        quantity: true,
        sku: {
          select: {
            stockQuantity: true,
            product: { select: { isActive: true, deletedAt: true } },
          },
        },
      },
    });
    if (!link) return;

    const live = isPaymentLinkLive(link);
    if (live === link.stripeActive) return;

    // Stripe first, then the row: a failure leaves the stored state wrong, so
    // the next scan selects the link again.
    try {
      await this.stripe.setPaymentLinkActive(link.stripePaymentLinkId, live);
    } catch (error) {
      this.logger.warn(
        { paymentLinkId: link.id, active: live, ...providerErrorLog(error) },
        'Stripe did not update the Payment Link',
      );
      throw error;
    }

    await this.prisma.paymentLink.updateMany({
      where: { id: link.id, stripeActive: link.stripeActive },
      data: { stripeActive: live },
    });
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<PaymentLinkSyncJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'Payment Link sync job failed');
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'Payment Link sync worker error',
    );
  }
}
