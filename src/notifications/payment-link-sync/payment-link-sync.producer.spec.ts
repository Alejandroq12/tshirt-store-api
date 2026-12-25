import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from './payment-link-sync.queue';
import { PaymentLinkSyncProducer } from './payment-link-sync.producer';

const LINK_ID = '11111111-1111-4111-8111-111111111111';

// What every producer shares (one job per id, the timeout, the restart of a
// failed job) is covered by queue/enqueue-once.spec.ts.
describe('PaymentLinkSyncProducer', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const queue = { getJob, add } as unknown as Queue<PaymentLinkSyncJob>;
  const producer = new PaymentLinkSyncProducer(queue);

  beforeEach(() => {
    jest.clearAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: `link-${LINK_ID}` });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enqueues one job per link', async () => {
    await producer.enqueue([LINK_ID]);

    expect(add.mock.calls).toEqual([
      [
        SYNC_PAYMENT_LINK_JOB,
        { paymentLinkId: LINK_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `link-${LINK_ID}` },
      ],
    ]);
  });

  it('logs an enqueue that fails instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(producer.enqueue([LINK_ID])).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'Payment Link sync jobs were not enqueued',
    );
  });
});
