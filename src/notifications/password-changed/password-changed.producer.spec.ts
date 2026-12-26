import type { Queue } from 'bullmq';

import { ENQUEUE_TIMEOUT_MS } from '../queue/enqueue-timeout';
import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  type PasswordChangedJob,
  SEND_PASSWORD_CHANGED_JOB,
} from './password-changed.queue';
import { PasswordChangedProducer } from './password-changed.producer';

const USER_ID = '11111111-1111-4111-8111-111111111111';

describe('PasswordChangedProducer', () => {
  const add = jest.fn();
  const producerWith = (client: Promise<{ status: string }>) =>
    new PasswordChangedProducer({
      add,
      client,
    } as unknown as Queue<PasswordChangedJob>);
  const producer = producerWith(Promise.resolve({ status: 'ready' }));

  beforeEach(() => {
    jest.clearAllMocks();
    add.mockResolvedValue({ id: '1' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('queues only the user id, with the retries of every other job', async () => {
    await producer.enqueue(USER_ID);

    expect(add).toHaveBeenCalledWith(
      SEND_PASSWORD_CHANGED_JOB,
      { userId: USER_ID },
      RETRYABLE_JOB_OPTIONS,
    );
    expect(RETRYABLE_JOB_OPTIONS.attempts).toBeGreaterThan(1);
  });

  it('rejects when Redis refuses the job', async () => {
    add.mockRejectedValue(new Error('connection refused'));

    await expect(producer.enqueue(USER_ID)).rejects.toThrow(
      'connection refused',
    );
  });

  it('rejects when Redis does not answer in time', async () => {
    jest.useFakeTimers();
    add.mockReturnValue(new Promise(() => undefined));

    const enqueued = expect(producer.enqueue(USER_ID)).rejects.toThrow(
      'enqueue timed out',
    );
    await jest.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS);

    await enqueued;
  });

  it('rejects at once, adding nothing, while Redis is not connected', async () => {
    const disconnected = producerWith(
      Promise.resolve({ status: 'reconnecting' }),
    );

    await expect(disconnected.enqueue(USER_ID)).rejects.toThrow(
      'Redis is not connected',
    );
    expect(add).not.toHaveBeenCalled();
  });

  it('adds nothing when the first connection arrives after the time limit', async () => {
    jest.useFakeTimers();
    let connect = (_client: { status: string }): void => undefined;
    const waiting = producerWith(
      new Promise((resolve) => {
        connect = resolve;
      }),
    );

    const enqueued = expect(waiting.enqueue(USER_ID)).rejects.toThrow(
      'enqueue timed out',
    );
    await jest.advanceTimersByTimeAsync(ENQUEUE_TIMEOUT_MS);
    await enqueued;
    connect({ status: 'ready' });
    await jest.advanceTimersByTimeAsync(0);

    expect(add).not.toHaveBeenCalled();
  });
});
