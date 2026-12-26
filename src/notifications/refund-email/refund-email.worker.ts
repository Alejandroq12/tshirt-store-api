import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import { fromMinorUnits } from '../../common/money/minor-units';
import { type EmailMessage, MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import {
  type PaidEvent,
  paymentOf,
} from '../../payments/services/settlement/event-payment';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../queue/job-failure';
import { retryWrite } from '../queue/retry-write';
import {
  REFUND_EMAIL_QUEUE,
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email.queue';

const REFUND_SELECT = {
  id: true,
  refundedAt: true,
  reviewRequiredAt: true,
  refundEmailSettledAt: true,
  payload: true,
  order: {
    select: { id: true, paidAt: true, client: { select: { email: true } } },
  },
} satisfies Prisma.StripeWebhookEventSelect;

type RefundedEvent = Prisma.StripeWebhookEventGetPayload<{
  select: typeof REFUND_SELECT;
}>;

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

  // The refund is always the whole payment, so the amount Stripe reported as
  // charged is the amount returned.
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
    // Only an order that was served has paid_at, and only its client cancels it.
    const outcome = order?.paidAt ? 'was cancelled' : 'could not be completed';
    const amount = `${fromMinorUnits(cents).toFixed(2)} ${currency.toUpperCase()}`;

    return {
      to,
      subject: 'Your payment was refunded',
      text:
        `${name} ${outcome}, so we refunded your payment of ${amount} in full. ` +
        'Your bank may take 5 to 10 business days to show it.',
    };
  }

  private async settle(id: string): Promise<void> {
    await retryWrite(() =>
      this.prisma.stripeWebhookEvent.updateMany({
        where: { id, refundEmailSettledAt: null },
        data: { refundEmailSettledAt: new Date() },
      }),
    );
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
