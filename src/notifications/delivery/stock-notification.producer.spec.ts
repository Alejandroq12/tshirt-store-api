import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { ENQUEUE_TIMEOUT_MS } from '../queue/enqueue-timeout';

import {
  FAILED_JOB_RETRY_AFTER_MS,
  RETRYABLE_JOB_OPTIONS,
} from '../queue/job-options';
import {
  SEND_STOCK_NOTIFICATION_JOB,
  type StockNotificationJob,
} from '../stock-notification.queue';
import { StockNotificationProducer } from './stock-notification.producer';

const NOTIFICATION_ID = '11111111-1111-4111-8111-111111111111';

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

  it('enqueues only the stable notification id with retries and backoff', async () => {
    await producer.enqueue([NOTIFICATION_ID, NOTIFICATION_ID]);

    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      SEND_STOCK_NOTIFICATION_JOB,
      { notificationId: NOTIFICATION_ID },
      { ...RETRYABLE_JOB_OPTIONS, jobId: NOTIFICATION_ID },
    );
  });

  it('restarts an exhausted failed job so the database outbox can recover it', async () => {
    const retry = jest.fn().mockResolvedValue(undefined);
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(true),
      retry,
    });

    await producer.enqueue([NOTIFICATION_ID]);

    expect(retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(add).not.toHaveBeenCalled();
  });

  it('leaves a job that failed less than the retry interval ago alone', async () => {
    const retry = jest.fn();
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(true),
      finishedOn: Date.now() - FAILED_JOB_RETRY_AFTER_MS + 60_000,
      retry,
    });

    await producer.enqueue([NOTIFICATION_ID]);

    expect(retry).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('does not duplicate a waiting or active job', async () => {
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(false),
    });

    await producer.enqueue([NOTIFICATION_ID]);

    expect(add).not.toHaveBeenCalled();
  });

  it('does not propagate Redis failure after the database transaction committed', async () => {
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(producer.enqueue([NOTIFICATION_ID])).resolves.toBeUndefined();
  });

  it('gives up on a Redis that does not answer instead of holding the caller', async () => {
    jest.useFakeTimers();
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    getJob.mockReturnValue(new Promise(() => undefined));

    const enqueued = producer.enqueue([NOTIFICATION_ID]);
    await jest.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS);

    await expect(enqueued).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'stock notification jobs were not enqueued',
    );
    warn.mockRestore();
    jest.useRealTimers();
  });

  it('does not access Redis for an empty set', async () => {
    await producer.enqueue([]);

    expect(getJob).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });
});
