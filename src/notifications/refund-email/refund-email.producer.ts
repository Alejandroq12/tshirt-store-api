import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';

import { withEnqueueTimeout } from '../queue/enqueue-timeout';
import { isDueForRetry, RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  REFUND_EMAIL_QUEUE,
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from '../stock-notification.queue';

@Injectable()
export class RefundEmailProducer {
  private readonly logger = new Logger(RefundEmailProducer.name);

  constructor(
    @InjectQueue(REFUND_EMAIL_QUEUE)
    private readonly queue: Queue<RefundEmailJob>,
  ) {}

  // A failed enqueue is only logged: the event stays without a settled email,
  // and the reconciliation scan enqueues it again.
  async enqueue(eventIds: string[]): Promise<void> {
    const ids = [...new Set(eventIds)].sort();
    if (ids.length === 0) return;

    const results = await Promise.allSettled(
      ids.map((eventId) => withEnqueueTimeout(this.enqueueOne(eventId))),
    );
    const failed = results.filter(({ status }) => status === 'rejected').length;

    if (failed > 0) {
      this.logger.warn(
        { requested: ids.length, failed },
        'Refund email jobs were not enqueued',
      );
    }
  }

  // One job id per event, so an email the scan selects again while its job is
  // waiting is not sent twice.
  private async enqueueOne(eventId: string): Promise<void> {
    const jobId = `refund-email-${eventId}`;
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      if ((await existing.isFailed()) && isDueForRetry(existing)) {
        await this.retry(existing);
      }
      return;
    }

    await this.queue.add(
      SEND_REFUND_EMAIL_JOB,
      { eventId },
      { ...RETRYABLE_JOB_OPTIONS, jobId },
    );
  }

  private async retry(job: Job<RefundEmailJob>): Promise<void> {
    await job.retry('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
  }
}
