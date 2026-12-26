import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  type CancellationAlertJob,
  SEND_CANCELLATION_ALERT_JOB,
} from './cancellation-alert.queue';
import { CancellationAlertProducer } from './cancellation-alert.producer';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';

// What every producer shares (one job per id, the timeout, the restart of a
// failed job) is covered by queue/enqueue-once.spec.ts.
describe('CancellationAlertProducer', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const queue = { getJob, add } as unknown as Queue<CancellationAlertJob>;
  const producer = new CancellationAlertProducer(queue);

  beforeEach(() => {
    jest.clearAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: `cancellation-alert-${ORDER_ID}` });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues one alert job per order', async () => {
    await producer.enqueue([ORDER_ID]);

    expect(add.mock.calls).toEqual([
      [
        SEND_CANCELLATION_ALERT_JOB,
        { orderId: ORDER_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `cancellation-alert-${ORDER_ID}` },
      ],
    ]);
  });

  it('logs an enqueue that fails instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(producer.enqueue([ORDER_ID])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'Cancellation alert jobs were not enqueued',
    );
  });
});
