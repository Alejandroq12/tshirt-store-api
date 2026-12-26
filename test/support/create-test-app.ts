import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import type { Application } from 'express';

import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { MailService } from '../../src/mail/mail.service';
import { ReconciliationProducer } from '../../src/notifications/reconciliation/reconciliation.producer';
import {
  RECONCILIATION_QUEUE,
  RECONCILIATION_SCHEDULER_ID,
} from '../../src/notifications/reconciliation/reconciliation.queue';
import { StripeClient } from '../../src/payments/services/stripe.client';
import { PrismaService } from '../../src/prisma/prisma.service';
import { S3StorageService } from '../../src/storage/s3-storage.service';
import { recordContractViolations } from './response-check';
import { ValidationProbeModule } from './validation-probe.module';

interface TestAppOverrides {
  mail?: Pick<MailService, 'send'>;
  // A PrismaClient built by the spec, for one that must observe every query.
  prisma?: object;
  storage?: Pick<S3StorageService, 'upload' | 'remove'>;
  stripe?: Pick<
    StripeClient,
    | 'constructEvent'
    | 'createPaymentIntent'
    | 'createPaymentLink'
    | 'cancelPaymentIntent'
    | 'setPaymentLinkActive'
    | 'refundPaymentIntent'
    | 'retrieveRefund'
    | 'isPaymentRefunded'
  >;
}

// A scheduled scan can claim a row halfway through a test, so tests enqueue
// their own scans. Redis keeps the schedule of an earlier run, so it is removed
// as well.
async function initWithoutScheduledScan(app: INestApplication): Promise<void> {
  jest
    .spyOn(ReconciliationProducer.prototype, 'onApplicationBootstrap')
    .mockImplementation(() => undefined);
  await app.init();
  await app
    .get<Queue>(getQueueToken(RECONCILIATION_QUEUE))
    .removeJobScheduler(RECONCILIATION_SCHEDULER_ID);
}

export async function createTestApp(
  overrides: TestAppOverrides = {},
): Promise<INestApplication> {
  const builder = Test.createTestingModule({
    imports: [AppModule, ValidationProbeModule],
  });

  if (overrides.mail) {
    builder.overrideProvider(MailService).useValue(overrides.mail);
  }
  if (overrides.storage) {
    builder.overrideProvider(S3StorageService).useValue(overrides.storage);
  }
  if (overrides.prisma) {
    builder.overrideProvider(PrismaService).useValue(overrides.prisma);
  }
  if (overrides.stripe) {
    builder.overrideProvider(StripeClient).useValue(overrides.stripe);
  }

  const moduleFixture: TestingModule = await builder.compile();

  const app = moduleFixture.createNestApplication({ rawBody: true });
  // First in the chain, so every response is checked against the contract.
  (app.getHttpAdapter().getInstance() as Application).use(
    recordContractViolations,
  );
  configureApp(app);
  await initWithoutScheduledScan(app);
  // Supertest starts a server that is not listening and closes it after the
  // first response, which resets the other requests sent at the same time.
  await app.listen(0, '127.0.0.1');

  return app;
}
