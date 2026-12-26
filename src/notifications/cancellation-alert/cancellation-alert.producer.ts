import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  CANCELLATION_ALERT_QUEUE,
  type CancellationAlertJob,
  SEND_CANCELLATION_ALERT_JOB,
} from './cancellation-alert.queue';

@Injectable()
export class CancellationAlertProducer {
  private readonly logger = new Logger(CancellationAlertProducer.name);

  constructor(
    @InjectQueue(CANCELLATION_ALERT_QUEUE)
    private readonly queue: Queue<CancellationAlertJob>,
  ) {}

  // A failed enqueue is only logged: the order keeps its due mark, and the
  // reconciliation scan enqueues it again. One job id per order, so an alert
  // the scan selects again while its job is waiting is not sent twice.
  async enqueue(orderIds: string[]): Promise<void> {
    await enqueueOnce<CancellationAlertJob>({
      queue: this.queue,
      ids: orderIds,
      jobOf: (orderId) => ({
        name: SEND_CANCELLATION_ALERT_JOB,
        data: { orderId },
        jobId: `cancellation-alert-${orderId}`,
      }),
      logger: this.logger,
      failureMessage: 'Cancellation alert jobs were not enqueued',
    });
  }
}
