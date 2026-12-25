import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';

import { withEnqueueTimeout } from '../queue/enqueue-timeout';
import { isDueForRetry, RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  PAYMENT_REFUND_QUEUE,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from '../stock-notification.queue';

@Injectable()
export class PaymentRefundProducer {
  private readonly logger = new Logger(PaymentRefundProducer.name);

  constructor(
    @InjectQueue(PAYMENT_REFUND_QUEUE)
    private readonly queue: Queue<PaymentRefundJob>,
  ) {}

  // A failed enqueue is only logged: the refund is already recorded on the
  // event, and the reconciliation scan enqueues it again.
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
        'Payment refund jobs were not enqueued',
      );
    }
  }

  // One job id per event, so a refund the scan selects again while its job is
  // waiting is not sent twice.
  private async enqueueOne(eventId: string): Promise<void> {
    const jobId = `refund-${eventId}`;
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      if ((await existing.isFailed()) && isDueForRetry(existing)) {
        await this.retry(existing);
      }
      return;
    }

    await this.queue.add(
      REFUND_PAYMENT_JOB,
      { eventId },
      { ...RETRYABLE_JOB_OPTIONS, jobId },
    );
  }

  private async retry(job: Job<PaymentRefundJob>): Promise<void> {
    await job.retry('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
  }
}
