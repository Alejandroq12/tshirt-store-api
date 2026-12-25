import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { ReconciliationProducer } from './reconciliation.producer';
import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  PROCESS_STRIPE_EVENT_JOB,
  RECONCILIATION_INTERVAL_MS,
  RECONCILIATION_SCHEDULER_ID,
  SCAN_PENDING_JOB,
  type StripeReconciliationJob,
} from './reconciliation.queue';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

describe('ReconciliationProducer', () => {
  const upsertJobScheduler = jest.fn();
  const getJob = jest.fn();
  const add = jest.fn();
  const on = jest.fn();
  const queue = {
    upsertJobScheduler,
    getJob,
    add,
    client: Promise.resolve({ on }),
  } as unknown as Queue<StripeReconciliationJob | Record<string, never>>;
  const producer = new ReconciliationProducer(queue);
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    jest.clearAllMocks();
    upsertJobScheduler.mockResolvedValue({});
    getJob.mockResolvedValue(undefined);
    add.mockResolvedValue({ id: `stripe-${EVENT_ID}` });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers one deterministic scheduled scan', async () => {
    producer.onApplicationBootstrap();
    await settle();

    expect(upsertJobScheduler).toHaveBeenCalledWith(
      RECONCILIATION_SCHEDULER_ID,
      { every: RECONCILIATION_INTERVAL_MS },
      {
        name: SCAN_PENDING_JOB,
        data: {},
        opts: RETRYABLE_JOB_OPTIONS,
      },
    );
  });

  it('returns from bootstrap without waiting for Redis', () => {
    upsertJobScheduler.mockReturnValue(new Promise(() => undefined));

    expect(producer.onApplicationBootstrap()).toBeUndefined();
  });

  it('does not fail application bootstrap when Redis is temporarily unavailable', async () => {
    upsertJobScheduler.mockRejectedValue(new Error('Redis unavailable'));

    producer.onApplicationBootstrap();

    await expect(settle()).resolves.toBeUndefined();
  });

  it('still registers the scan when it cannot follow Redis restarts', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const detached = new ReconciliationProducer({
      upsertJobScheduler,
      get client() {
        return Promise.reject(new Error('Redis unavailable'));
      },
    } as unknown as Queue<StripeReconciliationJob | Record<string, never>>);

    detached.onApplicationBootstrap();
    await settle();

    expect(upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'reconciliation schedule cannot follow Redis restarts',
    );
  });

  it('registers the scan again once Redis becomes ready', async () => {
    upsertJobScheduler.mockRejectedValueOnce(new Error('Redis unavailable'));

    producer.onApplicationBootstrap();
    await settle();

    expect(on).toHaveBeenCalledWith('ready', expect.any(Function));
    const [, reconnected] = on.mock.calls[0] as [string, () => void];
    upsertJobScheduler.mockClear();

    reconnected();
    await settle();

    expect(upsertJobScheduler).toHaveBeenCalledWith(
      RECONCILIATION_SCHEDULER_ID,
      { every: RECONCILIATION_INTERVAL_MS },
      {
        name: SCAN_PENDING_JOB,
        data: {},
        opts: RETRYABLE_JOB_OPTIONS,
      },
    );
  });

  it('enqueues one job per stored Stripe event', async () => {
    await producer.enqueueStripeEvents([EVENT_ID]);

    expect(add.mock.calls).toEqual([
      [
        PROCESS_STRIPE_EVENT_JOB,
        { eventId: EVENT_ID },
        { ...RETRYABLE_JOB_OPTIONS, jobId: `stripe-${EVENT_ID}` },
      ],
    ]);
  });

  it('logs an enqueue that fails instead of rejecting', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    add.mockRejectedValue(new Error('Redis unavailable'));

    await expect(
      producer.enqueueStripeEvents([EVENT_ID]),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      { requested: 1, failed: 1 },
      'Stripe reconciliation jobs were not enqueued',
    );
  });
});
