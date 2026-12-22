import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { providerErrorLog } from '../../logging/provider-error';
import {
  isAlreadyRefunded,
  StripeClient,
} from '../../payments/services/stripe.client';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../job-failure';
import {
  PAYMENT_REFUND_QUEUE,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from '../stock-notification.queue';

@Injectable()
@Processor(PAYMENT_REFUND_QUEUE, { concurrency: 5 })
export class PaymentRefundWorker extends WorkerHost {
  private readonly logger = new Logger(PaymentRefundWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
  ) {
    super();
  }

  async process(job: Job<PaymentRefundJob>): Promise<void> {
    if (job.name !== REFUND_PAYMENT_JOB) {
      throw new Error(`Unsupported payment refund job: ${job.name}`);
    }

    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id: job.data.eventId },
      select: { id: true, refundPaymentIntentId: true, refundedAt: true },
    });
    if (!event?.refundPaymentIntentId || event.refundedAt) return;

    // Stripe first, then the row: a failure leaves the refund unfinished, so
    // the job's retries and the next scan send it again under the same key.
    let stripeRefundId: string | null;
    try {
      stripeRefundId = (
        await this.stripe.refundPaymentIntent(event.refundPaymentIntentId)
      ).id;
    } catch (error) {
      // The key may be gone after 24 hours; Stripe then refuses a second
      // refund of the same payment, which means the first one went through.
      if (!isAlreadyRefunded(error)) {
        this.logger.warn(
          { eventId: event.id, ...providerErrorLog(error) },
          'Stripe did not refund the payment',
        );
        throw error;
      }
      stripeRefundId = null;
    }

    await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: event.id, refundedAt: null },
      data: { stripeRefundId, refundedAt: new Date() },
    });
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<PaymentRefundJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'Payment refund job failed');
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'Payment refund worker error',
    );
  }
}
