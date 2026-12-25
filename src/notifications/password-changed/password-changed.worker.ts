import { Injectable, Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { MailService } from '../../mail/mail.service';
import { PrismaService } from '../../prisma/prisma.service';
import { jobFailureLog } from '../queue/job-failure';
import {
  PASSWORD_CHANGED_QUEUE,
  type PasswordChangedJob,
  SEND_PASSWORD_CHANGED_JOB,
} from '../stock-notification.queue';

export const PASSWORD_CHANGED_EMAIL = {
  subject: 'Your password was changed',
  text: 'Your T-Shirt Store password was changed.',
} as const;

@Injectable()
@Processor(PASSWORD_CHANGED_QUEUE, { concurrency: 5 })
export class PasswordChangedWorker extends WorkerHost {
  private readonly logger = new Logger(PasswordChangedWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {
    super();
  }

  // An SMTP failure is thrown, so BullMQ retries the job with its backoff.
  async process(job: Job<PasswordChangedJob>): Promise<void> {
    if (job.name !== SEND_PASSWORD_CHANGED_JOB) {
      throw new Error(`Unsupported password email job: ${job.name}`);
    }

    const user = await this.prisma.user.findUnique({
      where: { id: job.data.userId },
      select: { email: true },
    });
    if (!user) return;

    await this.mail.send({ to: user.email, ...PASSWORD_CHANGED_EMAIL });
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<PasswordChangedJob> | undefined, error: Error): void {
    this.logger.warn(jobFailureLog(job, error), 'password email job failed');
  }

  // With a listener, BullMQ stops writing connection errors to console.error,
  // outside the redacting logger.
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      jobFailureLog(undefined, error),
      'password email worker error',
    );
  }
}
