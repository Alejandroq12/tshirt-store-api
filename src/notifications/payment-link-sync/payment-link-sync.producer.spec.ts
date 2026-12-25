import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import {
  FAILED_JOB_RETRY_AFTER_MS,
  RETRYABLE_JOB_OPTIONS,
} from '../queue/job-options';
import {
  type PaymentLinkSyncJob,
  SYNC_PAYMENT_LINK_JOB,
} from '../stock-notification.queue';
import { PaymentLinkSyncProducer } from './payment-link-sync.producer';

const LINK_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_LINK_ID = '22222222-2222-4222-8222-222222222222';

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

  it('enqueues one job per link with retries and backoff', async () => {
    await producer.enqueue([LINK_ID, LINK_ID]);

    expect(getJob).toHaveBeenCalledWith(`link-${LINK_ID}`);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      SYNC_PAYMENT_LINK_JOB,
      { paymentLinkId: LINK_ID },
      { ...RETRYABLE_JOB_OPTIONS, jobId: `link-${LINK_ID}` },
    );
  });

  it('neither duplicates nor restarts a job that is still queued', async () => {
    const retry = jest.fn();
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(false),
      retry,
    });

    await producer.enqueue([LINK_ID]);

    expect(add).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it('restarts a failed job once the retry interval has passed', async () => {
    const retry = jest.fn().mockResolvedValue(undefined);
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(true),
      finishedOn: Date.now() - FAILED_JOB_RETRY_AFTER_MS,
      retry,
    });

    await producer.enqueue([LINK_ID]);

    expect(retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
  });

  it('enqueues the other links and logs when one enqueue fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockImplementation(
      (_name: string, { paymentLinkId }: PaymentLinkSyncJob) =>
        paymentLinkId === LINK_ID
          ? Promise.reject(new Error('Redis unavailable'))
          : Promise.resolve({ id: `link-${paymentLinkId}` }),
    );

    await expect(
      producer.enqueue([LINK_ID, OTHER_LINK_ID]),
    ).resolves.toBeUndefined();

    expect(add).toHaveBeenCalledWith(
      SYNC_PAYMENT_LINK_JOB,
      { paymentLinkId: OTHER_LINK_ID },
      { ...RETRYABLE_JOB_OPTIONS, jobId: `link-${OTHER_LINK_ID}` },
    );
    expect(warn).toHaveBeenCalledWith(
      { requested: 2, failed: 1 },
      'Payment Link sync jobs were not enqueued',
    );
  });

  it('does not access Redis for an empty set', async () => {
    await producer.enqueue([]);

    expect(getJob).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });
});
