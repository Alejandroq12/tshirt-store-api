import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  type StockNotificationJob,
} from './stock-notification.queue';
import { StockNotificationProducer } from './stock-notification.producer';

const NOTIFICATION_ID = '11111111-1111-4111-8111-111111111111';

// What every producer shares (one job per id, the timeout, the restart of a
// failed job) is covered by queue/enqueue-once.spec.ts.
describe('StockNotificationProducer', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const queue = { getJob, add } as unknown as Queue<StockNotificationJob>;
  const producer = new StockNotificationProducer(queue);

  beforeEach(() => {
    jest.clearAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: NOTIFICATION_ID });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues the notification id, which is also the job id', async () => {
    await producer.enqueue([NOTIFICATION_ID]);

    expect(add.mock.calls).toEqual([
      [
        SEND_STOCK_NOTIFICATION_JOB,
        { notificationId: NOTIFICATION_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: NOTIFICATION_ID },
      ],
    ]);
  });

  it('logs an enqueue that fails instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(producer.enqueue([NOTIFICATION_ID])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'stock notification jobs were not enqueued',
    );
  });
});
