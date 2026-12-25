import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';

import { withEnqueueTimeout } from '../queue/enqueue-timeout';
import { isDueForRetry, RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from '../stock-notification.queue';

@Injectable()
export class PaymentLinkSyncProducer {
  private readonly logger = new Logger(PaymentLinkSyncProducer.name);

  constructor(
    @InjectQueue(PAYMENT_LINK_SYNC_QUEUE)
    private readonly queue: Queue<PaymentLinkSyncJob>,
  ) {}

  async enqueue(paymentLinkIds: string[]): Promise<void> {
    const ids = [...new Set(paymentLinkIds)].sort();
    if (ids.length === 0) return;

    const results = await Promise.allSettled(
      ids.map((paymentLinkId) =>
        withEnqueueTimeout(this.enqueueOne(paymentLinkId)),
      ),
    );
    const failed = results.filter(({ status }) => status === 'rejected').length;

    if (failed > 0) {
      this.logger.warn(
        { requested: ids.length, failed },
        'Payment Link sync jobs were not enqueued',
      );
    }
  }

  // One job id per link, so a link the scan selects again while its job is
  // waiting is not synced twice.
  private async enqueueOne(paymentLinkId: string): Promise<void> {
    const jobId = `link-${paymentLinkId}`;
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      if ((await existing.isFailed()) && isDueForRetry(existing)) {
        await this.retry(existing);
      }
      return;
    }

    await this.queue.add(
      SYNC_PAYMENT_LINK_JOB,
      { paymentLinkId },
      { ...RETRYABLE_JOB_OPTIONS, jobId },
    );
  }

  private async retry(job: Job<PaymentLinkSyncJob>): Promise<void> {
    await job.retry('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
  }
}
