import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  STOCK_NOTIFICATION_QUEUE,
  type StockNotificationJob,
} from './stock-notification.queue';

@Injectable()
export class StockNotificationProducer {
  private readonly logger = new Logger(StockNotificationProducer.name);

  constructor(
    @InjectQueue(STOCK_NOTIFICATION_QUEUE)
    private readonly queue: Queue<StockNotificationJob>,
  ) {}

  async enqueue(notificationIds: string[]): Promise<void> {
    await enqueueOnce<StockNotificationJob>({
      queue: this.queue,
      ids: notificationIds,
      jobOf: (notificationId) => ({
        name: SEND_STOCK_NOTIFICATION_JOB,
        data: { notificationId },
        jobId: notificationId,
      }),
      logger: this.logger,
      failureMessage: 'stock notification jobs were not enqueued',
    });
  }
}
