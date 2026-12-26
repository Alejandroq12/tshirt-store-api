import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  CHECK_REFUND_JOB,
  PAYMENT_REFUND_QUEUE,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from './payment-refund.queue';

@Injectable()
export class PaymentRefundProducer {
  private readonly logger = new Logger(PaymentRefundProducer.name);

  constructor(
    @InjectQueue(PAYMENT_REFUND_QUEUE)
    private readonly queue: Queue<PaymentRefundJob>,
  ) {}

  // A failed enqueue is only logged: the refund is already recorded on the
  // event, and the reconciliation scan enqueues it again. One job id per event,
  // so a refund the scan selects again while its job is waiting is not sent
  // twice.
  async enqueue(eventIds: string[]): Promise<void> {
    await enqueueOnce<PaymentRefundJob>({
      queue: this.queue,
      ids: eventIds,
      jobOf: (eventId) => ({
        name: REFUND_PAYMENT_JOB,
        data: { eventId },
        jobId: `refund-${eventId}`,
      }),
      logger: this.logger,
      failureMessage: 'Payment refund jobs were not enqueued',
    });
  }

  // Asks Stripe whether finished refunds still hold. Its own job id, so a check
  // never stands in for the refund of the same event.
  async enqueueChecks(eventIds: string[]): Promise<void> {
    await enqueueOnce<PaymentRefundJob>({
      queue: this.queue,
      ids: eventIds,
      jobOf: (eventId) => ({
        name: CHECK_REFUND_JOB,
        data: { eventId },
        jobId: `refund-check-${eventId}`,
      }),
      logger: this.logger,
      failureMessage: 'Refund check jobs were not enqueued',
    });
  }
}
