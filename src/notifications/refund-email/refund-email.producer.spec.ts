import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from './refund-email.queue';
import { RefundEmailProducer } from './refund-email.producer';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

// What every producer shares (one job per id, the timeout, the restart of a
// failed job) is covered by queue/enqueue-once.spec.ts.
describe('RefundEmailProducer', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const queue = { getJob, add } as unknown as Queue<RefundEmailJob>;
  const producer = new RefundEmailProducer(queue);

  beforeEach(() => {
    jest.clearAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: `refund-email-${EVENT_ID}` });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues one email job per event', async () => {
    await producer.enqueue([EVENT_ID]);

    expect(add.mock.calls).toEqual([
      [
        SEND_REFUND_EMAIL_JOB,
        { eventId: EVENT_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `refund-email-${EVENT_ID}` },
      ],
    ]);
  });

  it('logs an enqueue that fails instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(producer.enqueue([EVENT_ID])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'Refund email jobs were not enqueued',
    );
  });
});
