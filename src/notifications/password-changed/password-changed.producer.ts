import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import { withEnqueueTimeout } from '../queue/enqueue-timeout';
import { RETRYABLE_JOB_OPTIONS } from '../queue/job-options';
import {
  PASSWORD_CHANGED_QUEUE,
  type PasswordChangedJob,
  SEND_PASSWORD_CHANGED_JOB,
} from '../stock-notification.queue';

@Injectable()
export class PasswordChangedProducer {
  constructor(
    @InjectQueue(PASSWORD_CHANGED_QUEUE)
    private readonly queue: Queue<PasswordChangedJob>,
  ) {}

  // Rejects when Redis does not take the job in time, so the caller can send
  // the email itself. Each change is its own email, so the job id is not
  // fixed.
  async enqueue(userId: string): Promise<void> {
    await withEnqueueTimeout(
      this.queue.add(
        SEND_PASSWORD_CHANGED_JOB,
        { userId },
        RETRYABLE_JOB_OPTIONS,
      ),
    );
  }
}
