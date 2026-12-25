import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from './payment-link-sync.queue';

@Injectable()
export class PaymentLinkSyncProducer {
  private readonly logger = new Logger(PaymentLinkSyncProducer.name);

  constructor(
    @InjectQueue(PAYMENT_LINK_SYNC_QUEUE)
    private readonly queue: Queue<PaymentLinkSyncJob>,
  ) {}

  // One job id per link, so a link the scan selects again while its job is
  // waiting is not synced twice.
  async enqueue(paymentLinkIds: string[]): Promise<void> {
    await enqueueOnce<PaymentLinkSyncJob>({
      queue: this.queue,
      ids: paymentLinkIds,
      jobOf: (paymentLinkId) => ({
        name: SYNC_PAYMENT_LINK_JOB,
        data: { paymentLinkId },
        jobId: `link-${paymentLinkId}`,
      }),
      logger: this.logger,
      failureMessage: 'Payment Link sync jobs were not enqueued',
    });
  }
}
