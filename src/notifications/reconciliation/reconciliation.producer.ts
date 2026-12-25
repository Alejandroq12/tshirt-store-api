import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { enqueueOnce } from '../queue/enqueue-once';
import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  PROCESS_STRIPE_EVENT_JOB,
  RECONCILIATION_INTERVAL_MS,
  RECONCILIATION_QUEUE,
  RECONCILIATION_SCHEDULER_ID,
  SCAN_PENDING_JOB,
  type StripeReconciliationJob,
} from './reconciliation.queue';

type ReconciliationJob = StripeReconciliationJob | Record<string, never>;

@Injectable()
export class ReconciliationProducer implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReconciliationProducer.name);

  constructor(
    @InjectQueue(RECONCILIATION_QUEUE)
    private readonly queue: Queue<ReconciliationJob>,
  ) {}

  onApplicationBootstrap(): void {
    void this.followRedis();
    void this.registerSchedule();
  }

  private async followRedis(): Promise<void> {
    try {
      const client = await this.queue.client;
      client.on('ready', () => void this.registerSchedule());
    } catch {
      this.logger.warn('reconciliation schedule cannot follow Redis restarts');
    }
  }

  private async registerSchedule(): Promise<void> {
    try {
      await this.queue.upsertJobScheduler(
        RECONCILIATION_SCHEDULER_ID,
        { every: RECONCILIATION_INTERVAL_MS },
        {
          name: SCAN_PENDING_JOB,
          data: {},
          opts: RETRYABLE_JOB_OPTIONS,
        },
      );
    } catch {
      this.logger.warn('reconciliation schedule was not registered');
    }
  }

  async enqueueStripeEvents(eventIds: string[]): Promise<void> {
    await enqueueOnce<ReconciliationJob>({
      queue: this.queue,
      ids: eventIds,
      jobOf: (eventId) => ({
        name: PROCESS_STRIPE_EVENT_JOB,
        data: { eventId },
        jobId: `stripe-${eventId}`,
      }),
      logger: this.logger,
      failureMessage: 'Stripe reconciliation jobs were not enqueued',
    });
  }
}
