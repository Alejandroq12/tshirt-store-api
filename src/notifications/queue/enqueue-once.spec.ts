import type { Logger } from '@nestjs/common';

import { enqueueOnce } from './enqueue-once';
import { ENQUEUE_TIMEOUT_MS } from './enqueue-timeout';
import {
  FAILED_JOB_RETRY_AFTER_MS,
  RETRYABLE_JOB_OPTIONS,
} from './job-options';

interface ThingJob {
  thingId: string;
}

describe('enqueueOnce', () => {
  const getJob = jest.fn();
  const add = jest.fn();
  const warn = jest.fn();
  const enqueue = (ids: string[]) =>
    enqueueOnce<ThingJob>({
      queue: { getJob, add },
      ids,
      jobOf: (thingId) => ({
        name: 'do-thing',
        data: { thingId },
        jobId: `thing-${thingId}`,
      }),
      logger: { warn } as unknown as Logger,
      failureMessage: 'thing jobs were not enqueued',
    });
  const existingJob = (failed: boolean, finishedOn?: number) => {
    const retry = jest.fn().mockResolvedValue(undefined);
    getJob.mockResolvedValue({
      isFailed: jest.fn().mockResolvedValue(failed),
      finishedOn,
      retry,
    });
    return retry;
  };

  beforeEach(() => {
    jest.resetAllMocks();
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: 'thing-a' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('adds one job per distinct id, in order, with retries and its fixed job id', async () => {
    await enqueue(['b', 'a', 'b']);

    expect(getJob.mock.calls).toEqual([['thing-a'], ['thing-b']]);
    expect(add.mock.calls).toEqual([
      [
        'do-thing',
        { thingId: 'a' },
        { ...RETRYABLE_JOB_OPTIONS, jobId: 'thing-a' },
      ],
      [
        'do-thing',
        { thingId: 'b' },
        { ...RETRYABLE_JOB_OPTIONS, jobId: 'thing-b' },
      ],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not access Redis for an empty set', async () => {
    await enqueue([]);

    expect(getJob).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('neither duplicates nor restarts a job that is still queued', async () => {
    const retry = existingJob(false);

    await enqueue(['a']);

    expect(add).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([
    ['once the retry interval has passed', FAILED_JOB_RETRY_AFTER_MS],
    ['when it records no finish time', undefined],
  ])('restarts a failed job %s', async (_case, age) => {
    const retry = existingJob(
      true,
      age === undefined ? undefined : Date.now() - age,
    );

    await enqueue(['a']);

    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(add).not.toHaveBeenCalled();
  });

  it('leaves a job that failed less than the retry interval ago alone', async () => {
    const retry = existingJob(
      true,
      Date.now() - FAILED_JOB_RETRY_AFTER_MS + 60_000,
    );

    await enqueue(['a']);

    expect(retry).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('enqueues the other ids and logs how many failed, without rejecting', async () => {
    add.mockImplementation((_name: string, { thingId }: ThingJob) =>
      thingId === 'a'
        ? Promise.reject(new Error('Redis unavailable'))
        : Promise.resolve({ id: `thing-${thingId}` }),
    );

    await expect(enqueue(['a', 'b', 'b'])).resolves.toBeUndefined();

    expect(add).toHaveBeenCalledWith(
      'do-thing',
      { thingId: 'b' },
      { ...RETRYABLE_JOB_OPTIONS, jobId: 'thing-b' },
    );
    expect(warn.mock.calls).toEqual([
      [{ requested: 2, failed: 1 }, 'thing jobs were not enqueued'],
    ]);
  });

  it('gives up on a Redis that does not answer instead of holding the caller', async () => {
    jest.useFakeTimers();
    getJob.mockReturnValue(new Promise(() => undefined));

    const enqueued = enqueue(['a']);
    await jest.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS);

    await expect(enqueued).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'thing jobs were not enqueued',
    );
  });
});
