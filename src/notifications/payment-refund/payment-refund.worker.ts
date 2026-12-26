import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';
import type Stripe from 'stripe';

import { providerErrorLog } from '../../logging/provider-error';
import {
  isAlreadyRefunded,
  isRefusedByStripe,
  StripeClient,
} from '../../payments/services/stripe.client';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../queue/job-failure';
import { RefundEmailProducer } from '../refund-email/refund-email.producer';
import { ReviewAlertProducer } from '../review-alert/review-alert.producer';
import {
  CHECK_REFUND_JOB,
  PAYMENT_REFUND_QUEUE,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from './payment-refund.queue';

// Stripe took the request but returned no money. Its documentation asks for
// another way to pay the buyer back, which a person has to choose:
// https://docs.stripe.com/refunds#failed-refunds
const returnedNoMoney = ({ status }: Stripe.Refund): boolean =>
  status === 'failed' || status === 'canceled';

// chk_webhook_refund keeps stripe_refund_id for finished refunds, so the failed
// one is named in the reason.
const endedAs = ({ id, status }: Stripe.Refund): string =>
  `Stripe refund ${id} ended as ${status}`;

@Injectable()
@Processor(PAYMENT_REFUND_QUEUE, { concurrency: 5 })
export class PaymentRefundWorker extends WorkerHost {
  private readonly logger = new Logger(PaymentRefundWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeClient,
    private readonly refundEmails: RefundEmailProducer,
    private readonly reviewAlerts: ReviewAlertProducer,
  ) {
    super();
  }

  async process(job: Job<PaymentRefundJob>): Promise<void> {
    if (job.name === REFUND_PAYMENT_JOB) {
      await this.refund(job.data.eventId);
      return;
    }
    if (job.name === CHECK_REFUND_JOB) {
      await this.check(job.data.eventId);
      return;
    }

    throw new Error(`Unsupported payment refund job: ${job.name}`);
  }

  private async refund(eventId: string): Promise<void> {
    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        refundPaymentIntentId: true,
        refundedAt: true,
        reviewRequiredAt: true,
        errorMessage: true,
      },
    });
    if (
      !event?.refundPaymentIntentId ||
      event.refundedAt ||
      event.reviewRequiredAt
    ) {
      return;
    }

    // Stripe first, then the row: a failure leaves the refund unfinished, so
    // the job's retries and the next scan send it again under the same key.
    let refund: Stripe.Refund | null;
    try {
      refund = await this.stripe.refundPaymentIntent(
        event.refundPaymentIntentId,
      );
    } catch (error) {
      // The key may be gone after 24 hours; Stripe then refuses a second
      // refund of the same payment, which means the first one went through.
      // Asked first: both refusals have the same type.
      if (isAlreadyRefunded(error)) {
        refund = null;
      } else if (isRefusedByStripe(error)) {
        await this.sendToReview(
          event,
          `Stripe refused the refund: ${error.code}`,
          {
            refundedAt: null,
          },
        );
        return;
      } else {
        this.logger.warn(
          { eventId: event.id, ...providerErrorLog(error) },
          'Stripe did not refund the payment',
        );
        throw error;
      }
    }

    if (refund && returnedNoMoney(refund)) {
      await this.sendToReview(event, endedAs(refund), { refundedAt: null });
      return;
    }

    await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: event.id, refundedAt: null },
      data: { stripeRefundId: refund?.id ?? null, refundedAt: new Date() },
    });
    // A separate job: if the email fails, only the email is retried.
    await this.refundEmails.enqueue([event.id]);
  }

  // A bank can return the money days after Stripe accepted the refund. The row
  // keeps refunded_at then: chk_webhook_refund requires it beside the refund id,
  // and without it the refund scan would pay the same money out again.
  private async check(eventId: string): Promise<void> {
    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        stripeRefundId: true,
        reviewRequiredAt: true,
        errorMessage: true,
      },
    });
    if (!event?.stripeRefundId || event.reviewRequiredAt) return;

    const problem = await this.problemWith(event.stripeRefundId);
    if (problem) {
      await this.sendToReview(event, problem, { refundedAt: { not: null } });
      return;
    }

    await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: event.id },
      data: { refundCheckedAt: new Date() },
    });
  }

  // Null while the refund still holds. One Stripe cannot find was not made with
  // this account's key, and asking again every day would not change that.
  private async problemWith(refundId: string): Promise<string | null> {
    try {
      const refund = await this.stripe.retrieveRefund(refundId);
      return returnedNoMoney(refund) ? endedAs(refund) : null;
    } catch (error) {
      if (!isRefusedByStripe(error)) throw error;
      return `Stripe could not find refund ${refundId}: ${error.code}`;
    }
  }

  private async sendToReview(
    event: { id: string; errorMessage: string | null },
    outcome: string,
    stillIn: Pick<Prisma.StripeWebhookEventWhereInput, 'refundedAt'>,
  ): Promise<void> {
    const { count } = await this.prisma.stripeWebhookEvent.updateMany({
      where: { id: event.id, ...stillIn, reviewRequiredAt: null },
      data: {
        reviewRequiredAt: new Date(),
        reviewAlertSettledAt: null,
        errorMessage: event.errorMessage
          ? `${event.errorMessage}; ${outcome}`
          : outcome,
      },
    });
    if (count === 1) {
      this.logger.error({ eventId: event.id }, 'Payment refund needs review');
      await this.reviewAlerts.enqueue([event.id]);
    }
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
