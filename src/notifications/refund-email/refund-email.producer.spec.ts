import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import {
  FAILED_JOB_RETRY_AFTER_MS,
  RETRYABLE_JOB_OPTIONS,
} from '../queue/job-options';
import {
  type RefundEmailJob,
  SEND_REFUND_EMAIL_JOB,
} from '../stock-notification.queue';
import { RefundEmailProducer } from './refund-email.producer';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_EVENT_ID = '22222222-2222-4222-8222-222222222222';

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

  it('enqueues one job per event with retries and backoff', async () => {
    await producer.enqueue([EVENT_ID, EVENT_ID]);

    expect(getJob).toHaveBeenCalledWith(`refund-email-${EVENT_ID}`);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      SEND_REFUND_EMAIL_JOB,
      { eventId: EVENT_ID },
      { ...RETRYABLE_JOB_OPTIONS, jobId: `refund-email-${EVENT_ID}` },
    );
  });

  it('neither duplicates nor restarts a job that is still queued', async () => {
    const retry = jest.fn();
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(false),
      retry,
    });

    await producer.enqueue([EVENT_ID]);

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

    await producer.enqueue([EVENT_ID]);

    expect(retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
  });

  it('does not restart a failed job before the retry interval', async () => {
    const retry = jest.fn();
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(true),
      finishedOn: Date.now(),
      retry,
    });

    await producer.enqueue([EVENT_ID]);

    expect(retry).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('enqueues the other emails and logs when one enqueue fails', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockImplementation((_name: string, { eventId }: RefundEmailJob) =>
      eventId === EVENT_ID
        ? Promise.reject(new Error('Redis unavailable'))
        : Promise.resolve({ id: `refund-email-${eventId}` }),
    );

    await expect(
      producer.enqueue([EVENT_ID, OTHER_EVENT_ID]),
    ).resolves.toBeUndefined();

    expect(add).toHaveBeenCalledWith(
      SEND_REFUND_EMAIL_JOB,
      { eventId: OTHER_EVENT_ID },
      { ...RETRYABLE_JOB_OPTIONS, jobId: `refund-email-${OTHER_EVENT_ID}` },
    );
    expect(warn).toHaveBeenCalledWith(
      { requested: 2, failed: 1 },
      'Refund email jobs were not enqueued',
    );
  });

  it('does not access Redis for an empty set', async () => {
    await producer.enqueue([]);

    expect(getJob).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });
});
