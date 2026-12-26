import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  REVIEW_ALERT_QUEUE,
  type ReviewAlertJob,
  SEND_REVIEW_ALERT_JOB,
} from './review-alert.queue';

@Injectable()
export class ReviewAlertProducer {
  private readonly logger = new Logger(ReviewAlertProducer.name);

  constructor(
    @InjectQueue(REVIEW_ALERT_QUEUE)
    private readonly queue: Queue<ReviewAlertJob>,
  ) {}

  // A failed enqueue is only logged: the event stays without a settled alert,
  // and the reconciliation scan enqueues it again. One job id per event, so an
  // alert the scan selects again while its job is waiting is not sent twice.
  async enqueue(eventIds: string[]): Promise<void> {
    await enqueueOnce<ReviewAlertJob>({
      queue: this.queue,
      ids: eventIds,
      jobOf: (eventId) => ({
        name: SEND_REVIEW_ALERT_JOB,
        data: { eventId },
        jobId: `review-alert-${eventId}`,
      }),
      logger: this.logger,
      failureMessage: 'Review alert jobs were not enqueued',
    });
  }
}
