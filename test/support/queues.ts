import { randomUUID } from 'node:crypto';

import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import type { JobType, Queue } from 'bullmq';

import {
  RECONCILIATION_QUEUE,
  SCAN_PENDING_JOB,
} from '../../src/notifications/reconciliation/reconciliation.queue';

export const runScan = async (app: INestApplication): Promise<void> => {
  await app.get<Queue>(getQueueToken(RECONCILIATION_QUEUE)).add(
    SCAN_PENDING_JOB,
    {},
    {
      jobId: `scan-${randomUUID()}`,
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
};

// A job waiting for its next attempt is work left, except in the
// reconciliation queue: an event that keeps failing waits there on purpose.
const pendingStates = (name: string): JobType[] =>
  name === RECONCILIATION_QUEUE
    ? ['waiting', 'active']
    : ['waiting', 'active', 'delayed'];

const settleQueue = async (
  app: INestApplication,
  name: string,
): Promise<void> => {
  const queue = app.get<Queue>(getQueueToken(name));
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const counts = await queue.getJobCounts(...pendingStates(name));
    if (Object.values(counts).every((count) => count === 0)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`Expected the queue ${name} to finish`);
};

// Waits for the queues to go idle one after the other, so a later assertion
// sees everything they did. Name a queue before the ones its jobs fill.
export const settleQueues = async (
  app: INestApplication,
  ...names: string[]
): Promise<void> => {
  for (const name of names) await settleQueue(app, name);
};
