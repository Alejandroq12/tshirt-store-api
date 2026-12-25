import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  REFUND_EMAIL_QUEUE,
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email.queue';

@Injectable()
export class RefundEmailProducer {
  private readonly logger = new Logger(RefundEmailProducer.name);

  constructor(
    @InjectQueue(REFUND_EMAIL_QUEUE)
    private readonly queue: Queue<RefundEmailJob>,
  ) {}

  // A failed enqueue is only logged: the event stays without a settled email,
  // and the reconciliation scan enqueues it again. One job id per event, so an
  // email the scan selects again while its job is waiting is not sent twice.
  async enqueue(eventIds: string[]): Promise<void> {
    await enqueueOnce<RefundEmailJob>({
      queue: this.queue,
      ids: eventIds,
      jobOf: (eventId) => ({
        name: SEND_REFUND_EMAIL_JOB,
        data: { eventId },
        jobId: `refund-email-${eventId}`,
      }),
      logger: this.logger,
      failureMessage: 'Refund email jobs were not enqueued',
    });
  }
}
