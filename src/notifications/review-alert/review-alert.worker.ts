import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Prisma } from '@prisma/client';
import type { Job } from 'bullmq';

import { API_PREFIX } from '../../bootstrap';
import type { EmailMessage } from '../../mail/mail.service';
import {
  orderIdOf,
  type PaidEvent,
} from '../../payments/services/settlement/event-payment';
import { PrismaService } from '../../prisma/prisma.service';
import { ManagerMailService } from '../manager-mail/manager-mail.service';
import { jobFailureLog } from '../queue/job-failure';
import { retryWrite } from '../queue/retry-write';
import {
  REVIEW_ALERT_QUEUE,
  type ReviewAlertJob,
  SEND_REVIEW_ALERT_JOB,
} from './review-alert.queue';

const REVIEW_SELECT = {
  id: true,
  stripeEventId: true,
  orderId: true,
  payload: true,
  errorMessage: true,
  reviewRequiredAt: true,
  reviewAlertSettledAt: true,
  reviewSettledAt: true,
} satisfies Prisma.StripeWebhookEventSelect;

type EventInReview = Prisma.StripeWebhookEventGetPayload<{
  select: typeof REVIEW_SELECT;
}>;

// The webhook links an event to its order only when it settles the payment, so
// one that went to review names its order in the metadata of the intent.
const orderOf = ({ orderId, payload }: EventInReview): string | null =>
  orderId ?? orderIdOf(payload as unknown as PaidEvent);

const reviewAlert = (event: EventInReview): Omit<EmailMessage, 'to'> => ({
  subject: 'A payment needs review',
  text: [
    'A payment could not be settled and is waiting for a person.',
    '',
    `Reason: ${event.errorMessage ?? 'not recorded'}`,
    `Stripe event: ${event.stripeEventId}`,
    `Order: ${orderOf(event) ?? 'none'}`,
    `Stored event: ${event.id}`,
    '',
    `Settle it or try it again at /${API_PREFIX}/payment-reviews/${event.id}`,
  ].join('\n'),
});

@Injectable()
@Processor(REVIEW_ALERT_QUEUE, { concurrency: 5 })
export class ReviewAlertWorker extends WorkerHost {
  private readonly logger = new Logger(ReviewAlertWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly managers: ManagerMailService,
  ) {
    super();
  }

  async process(job: Job<ReviewAlertJob>): Promise<void> {
    if (job.name !== SEND_REVIEW_ALERT_JOB) {
      throw new Error(`Unsupported review alert job: ${job.name}`);
    }

    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id: job.data.eventId },
      select: REVIEW_SELECT,
    });
    if (
      !event?.reviewRequiredAt ||
      event.reviewAlertSettledAt ||
      event.reviewSettledAt
    ) {
      return;
    }

    const dropped = await this.managers.send(reviewAlert(event));
    if (dropped) {
      this.logger.error(
        { eventId: event.id },
        `review alert dropped: ${dropped}`,
      );
    }
    await retryWrite(() =>
      this.prisma.stripeWebhookEvent.updateMany({
        where: { id: event.id, reviewAlertSettledAt: null },
        data: { reviewAlertSettledAt: new Date() },
      }),
    );
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<ReviewAlertJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'review alert job failed');
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'review alert worker error',
    );
  }
}
