import type { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

import { withEnqueueTimeout } from './enqueue-timeout';
import { isDueForRetry, RETRYABLE_JOB_OPTIONS } from './job-options';

interface OnceJob<Data> {
  name: string;
  data: Data;
  jobId: string;
}

interface EnqueueOnceOptions<Data> {
  queue: Pick<
    Queue<Data, unknown, string, Data, unknown, string>,
    'getJob' | 'add'
  >;
  ids: string[];
  // The job id is fixed per id: that is what lets a second enqueue find the
  // job the first one added.
  jobOf: (id: string) => OnceJob<Data>;
  logger: Logger;
  failureMessage: string;
}

const addOrRetry = async <Data>(
  queue: EnqueueOnceOptions<Data>['queue'],
  { name, data, jobId }: OnceJob<Data>,
): Promise<void> => {
  const existing = await queue.getJob(jobId);
  if (existing) {
    if ((await existing.isFailed()) && isDueForRetry(existing)) {
      await existing.retry('failed', {
        resetAttemptsMade: true,
        resetAttemptsStarted: true,
      });
    }
    return;
  }

  await queue.add(name, data, { ...RETRYABLE_JOB_OPTIONS, jobId });
};

// Never rejects: the work is already recorded in the database, and the
// reconciliation scan enqueues again whatever did not reach Redis, so a failure
// is only logged.
export const enqueueOnce = async <Data>({
  queue,
  ids,
  jobOf,
  logger,
  failureMessage,
}: EnqueueOnceOptions<Data>): Promise<void> => {
  const uniqueIds = [...new Set(ids)].sort();
  if (uniqueIds.length === 0) return;

  const results = await Promise.allSettled(
    uniqueIds.map((id) => withEnqueueTimeout(addOrRetry(queue, jobOf(id)))),
  );
  const failed = results.filter(({ status }) => status === 'rejected').length;

  if (failed > 0) {
    logger.warn({ requested: uniqueIds.length, failed }, failureMessage);
  }
};
