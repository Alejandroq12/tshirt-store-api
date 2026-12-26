import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Prisma, UserRole } from '@prisma/client';
import type { Job } from 'bullmq';
import type Stripe from 'stripe';

import { type EmailMessage, MailService } from '../../mail/mail.service';
import { isRecipientRefused } from '../../mail/recipient-refusal';
import { PrismaService } from '../../prisma/prisma.service';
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
} satisfies Prisma.StripeWebhookEventSelect;

type EventInReview = Prisma.StripeWebhookEventGetPayload<{
  select: typeof REVIEW_SELECT;
}>;

// The webhook links an event to its order only when it settles the payment, so
// one that went to review names its order in the metadata of the intent.
const orderOf = ({ orderId, payload }: EventInReview): string | undefined => {
  if (orderId) return orderId;
  const event = payload as unknown as Stripe.PaymentIntentSucceededEvent;
  return event.data?.object.metadata?.orderId;
};

const reviewAlert = (event: EventInReview): Omit<EmailMessage, 'to'> => ({
  subject: 'A payment needs review',
  text: [
    'A payment could not be settled and is waiting for a person.',
    '',
    `Reason: ${event.errorMessage ?? 'not recorded'}`,
    `Stripe event: ${event.stripeEventId}`,
    `Order: ${orderOf(event) ?? 'none'}`,
    `Stored event: ${event.id}`,
  ].join('\n'),
});

@Injectable()
@Processor(REVIEW_ALERT_QUEUE, { concurrency: 5 })
export class ReviewAlertWorker extends WorkerHost {
  private readonly logger = new Logger(ReviewAlertWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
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
    if (!event?.reviewRequiredAt || event.reviewAlertSettledAt) return;

    await this.alertManagers(event);
    await retryWrite(() =>
      this.prisma.stripeWebhookEvent.updateMany({
        where: { id: event.id, reviewAlertSettledAt: null },
        data: { reviewAlertSettledAt: new Date() },
      }),
    );
  }

  // One email to every manager, so a retry cannot reach some of them twice. The
  // server delivers it to the addresses it accepts. With nobody to write to, a
  // retry changes nothing: the error line is what is left.
  private async alertManagers(event: EventInReview): Promise<void> {
    const managers = await this.prisma.user.findMany({
      where: { role: UserRole.MANAGER },
      select: { email: true },
      orderBy: { email: 'asc' },
    });
    if (managers.length === 0) {
      this.logger.error(
        { eventId: event.id },
        'review alert dropped: there are no managers',
      );
      return;
    }

    try {
      await this.mail.send({
        to: managers.map(({ email }) => email).join(', '),
        ...reviewAlert(event),
      });
    } catch (error) {
      if (!isRecipientRefused(error)) throw error;
      this.logger.error(
        { eventId: event.id },
        'review alert dropped: every manager was refused',
      );
    }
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
