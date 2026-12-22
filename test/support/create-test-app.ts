import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Application } from 'express';

import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { MailService } from '../../src/mail/mail.service';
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
  >;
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
  await app.init();

  return app;
}
