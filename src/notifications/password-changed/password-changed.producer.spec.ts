import type { Queue } from 'bullmq';

import { ENQUEUE_TIMEOUT_MS } from '../queue/enqueue-timeout';
import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  type PasswordChangedJob,
  SEND_PASSWORD_CHANGED_JOB,
} from '../stock-notification.queue';
import { PasswordChangedProducer } from './password-changed.producer';

const USER_ID = '11111111-1111-4111-8111-111111111111';

describe('PasswordChangedProducer', () => {
  const add = jest.fn();
  const queue = { add } as unknown as Queue<PasswordChangedJob>;
  const producer = new PasswordChangedProducer(queue);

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
});
