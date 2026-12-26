import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  CHECK_REFUND_JOB,
  type PaymentRefundJob,
  REFUND_PAYMENT_JOB,
} from './payment-refund.queue';
import { PaymentRefundProducer } from './payment-refund.producer';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

// What every producer shares (one job per id, the timeout, the restart of a
// failed job) is covered by queue/enqueue-once.spec.ts.
describe('PaymentRefundProducer', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const queue = { getJob, add } as unknown as Queue<PaymentRefundJob>;
  const producer = new PaymentRefundProducer(queue);

  beforeEach(() => {
    jest.clearAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: `refund-${EVENT_ID}` });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues one refund job per event', async () => {
    await producer.enqueue([EVENT_ID]);

    expect(add.mock.calls).toEqual([
      [
        REFUND_PAYMENT_JOB,
        { eventId: EVENT_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `refund-${EVENT_ID}` },
      ],
    ]);
  });

  it('enqueues one check job per event, apart from its refund', async () => {
    await producer.enqueueChecks([EVENT_ID]);

    expect(add.mock.calls).toEqual([
      [
        CHECK_REFUND_JOB,
        { eventId: EVENT_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `refund-check-${EVENT_ID}` },
      ],
    ]);
  });

  it.each([
    [
      'refund',
      () => producer.enqueue([EVENT_ID]),
      'Payment refund jobs were not enqueued',
    ],
    [
      'check',
      () => producer.enqueueChecks([EVENT_ID]),
      'Refund check jobs were not enqueued',
    ],
  ])(
    'logs a %s that is not enqueued instead of rejecting',
    async (_job, enqueue, message) => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      add.mockRejectedValue(new Error('Redis unavailable'));

      await expect(enqueue()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith({ requested: 1, failed: 1 }, message);
    },
  );
});
