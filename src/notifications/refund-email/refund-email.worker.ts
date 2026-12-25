import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';
import type Stripe from 'stripe';

import { fromMinorUnits } from '../../common/money/minor-units';
import { type EmailMessage, MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import { PrismaService } from '../../prisma/prisma.service';
import { RECORD_SENT_RETRY_DELAYS_MS } from '../delivery/stock-notification.worker';
import { jobFailureLog } from '../queue/job-failure';
import {
  REFUND_EMAIL_QUEUE,
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from '../stock-notification.queue';

const REFUND_SELECT = {
  id: true,
  refundedAt: true,
  reviewRequiredAt: true,
  refundEmailSettledAt: true,
  payload: true,
  order: { select: { id: true, client: { select: { email: true } } } },
} satisfies Prisma.StripeWebhookEventSelect;

type RefundedEvent = Prisma.StripeWebhookEventGetPayload<{
  select: typeof REFUND_SELECT;
}>;

type PaidEvent =
  Stripe.CheckoutSessionCompletedEvent | Stripe.PaymentIntentSucceededEvent;

// The refund is always the whole payment, so the amount Stripe reported as
// charged is the amount returned.
const paymentOf = (event: PaidEvent) => {
  if (event.type === 'payment_intent.succeeded') {
    const { amount_received, currency } = event.data.object;
    return { cents: amount_received, currency, email: null };
  }
  const { amount_total, currency, customer_details, customer_email } =
    event.data.object;
  return {
    cents: amount_total,
    currency,
    email: customer_details?.email ?? customer_email,
  };
};

@Injectable()
@Processor(REFUND_EMAIL_QUEUE, { concurrency: 5 })
export class RefundEmailWorker extends WorkerHost {
  private readonly logger = new Logger(RefundEmailWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {
    super();
  }

  async process(job: Job<RefundEmailJob>): Promise<void> {
    if (job.name !== SEND_REFUND_EMAIL_JOB) {
      throw new Error(`Unsupported refund email job: ${job.name}`);
    }

    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id: job.data.eventId },
      select: REFUND_SELECT,
    });
    if (
      !event?.refundedAt ||
      event.reviewRequiredAt ||
      event.refundEmailSettledAt
    ) {
      return;
    }

    try {
      await this.mail.send(this.message(event));
    } catch (error) {
      // Retrying a refused recipient only repeats the refusal. A refused
      // sender is not the buyer's fault, so it is retried.
      if (!isRecipientRefused(error)) throw error;
      this.logger.log(
        { eventId: event.id },
        'refund email dropped: recipient refused',
      );
    }

    await this.settle(event.id);
  }

  private message({ payload, order }: RefundedEvent): EmailMessage {
    const { cents, currency, email } = paymentOf(
      payload as unknown as PaidEvent,
    );
    const to = order?.client.email ?? email;
    // The webhook records no refund without these; they are optional only in
    // Stripe's types.
    if (!to || cents === null || !currency) {
      throw new Error('Refunded event has no recipient or amount');
    }

    const name = order ? `Your order ${order.id}` : 'Your order';
    const amount = `${fromMinorUnits(cents).toFixed(2)} ${currency.toUpperCase()}`;

    return {
      to,
      subject: 'Your payment was refunded',
      text:
        `${name} could not be completed, so we refunded your payment of ${amount} in full. ` +
        'Your bank may take 5 to 10 business days to show it.',
    };
  }

  // SMTP may have accepted the email by now, and a failed write that reaches
  // BullMQ sends it again, so a short database blip is retried here.
  private async settle(id: string): Promise<void> {
    for (const delay of [...RECORD_SENT_RETRY_DELAYS_MS, null]) {
      try {
        await this.prisma.stripeWebhookEvent.updateMany({
          where: { id, refundEmailSettledAt: null },
          data: { refundEmailSettledAt: new Date() },
        });
        return;
      } catch (error) {
        if (delay === null) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<RefundEmailJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'refund email job failed');
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'refund email worker error',
    );
  }
}
