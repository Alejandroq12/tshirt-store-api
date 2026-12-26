import { Logger, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

import type { EnvironmentVariables } from '../config/env.validation';
import { providerErrorLog } from '../logging/provider-error';
import { MailModule } from '../mail/mail.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PasswordChangedProducer } from './password-changed/password-changed.producer';
import { PasswordChangedWorker } from './password-changed/password-changed.worker';
import { PaymentLinkSyncProducer } from './payment-link-sync/payment-link-sync.producer';
import { PaymentRefundProducer } from './payment-refund/payment-refund.producer';
import { RefundEmailProducer } from './refund-email/refund-email.producer';
import { RefundEmailWorker } from './refund-email/refund-email.worker';
import { CancellationAlertProducer } from './cancellation-alert/cancellation-alert.producer';
import { ReviewAlertProducer } from './review-alert/review-alert.producer';
import { ReviewAlertWorker } from './review-alert/review-alert.worker';
import { ReconciliationProducer } from './reconciliation/reconciliation.producer';
import { CancellationAlertWorker } from './cancellation-alert/cancellation-alert.worker';
import { ManagerMailService } from './manager-mail/manager-mail.service';
import { STOCK_NOTIFICATION_QUEUE } from './delivery/stock-notification.queue';
import { PAYMENT_LINK_SYNC_QUEUE } from './payment-link-sync/payment-link-sync.queue';
import { PAYMENT_REFUND_QUEUE } from './payment-refund/payment-refund.queue';
import { REFUND_EMAIL_QUEUE } from './refund-email/refund-email.queue';
import { CANCELLATION_ALERT_QUEUE } from './cancellation-alert/cancellation-alert.queue';
import { REVIEW_ALERT_QUEUE } from './review-alert/review-alert.queue';
import { PASSWORD_CHANGED_QUEUE } from './password-changed/password-changed.queue';
import { RECONCILIATION_QUEUE } from './reconciliation/reconciliation.queue';
import { StockCycleService } from './stock-cycle/stock-cycle.service';
import { StockLedgerService } from './stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from './delivery/stock-notification.producer';
import { StockNotificationWorker } from './delivery/stock-notification.worker';

export const QUEUE_NAMES = [
  STOCK_NOTIFICATION_QUEUE,
  RECONCILIATION_QUEUE,
  PAYMENT_LINK_SYNC_QUEUE,
  PAYMENT_REFUND_QUEUE,
  REFUND_EMAIL_QUEUE,
  REVIEW_ALERT_QUEUE,
  CANCELLATION_ALERT_QUEUE,
  PASSWORD_CHANGED_QUEUE,
] as const;

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<EnvironmentVariables, true>) => {
        const url = config.get('REDIS_URL', { infer: true });

        return {
          connection: {
            url,
            ...(url.startsWith('rediss://')
              ? { tls: { rejectUnauthorized: false } }
              : {}),
          },
          prefix: `{tshirt-${config.get('NODE_ENV', { infer: true })}}`,
        };
      },
    }),
    BullModule.registerQueue(...QUEUE_NAMES.map((name) => ({ name }))),
    PrismaModule,
    MailModule,
  ],
  providers: [
    StockCycleService,
    StockLedgerService,
    StockNotificationProducer,
    ReconciliationProducer,
    PaymentLinkSyncProducer,
    PaymentRefundProducer,
    RefundEmailProducer,
    ReviewAlertProducer,
    CancellationAlertProducer,
    PasswordChangedProducer,
    StockNotificationWorker,
    PasswordChangedWorker,
    RefundEmailWorker,
    ManagerMailService,
    ReviewAlertWorker,
    CancellationAlertWorker,
  ],
  exports: [
    BullModule,
    StockCycleService,
    StockLedgerService,
    StockNotificationProducer,
    ReconciliationProducer,
    PaymentLinkSyncProducer,
    PaymentRefundProducer,
    RefundEmailProducer,
    ReviewAlertProducer,
    CancellationAlertProducer,
    PasswordChangedProducer,
  ],
})
export class NotificationsModule implements OnModuleInit {
  private readonly logger = new Logger(NotificationsModule.name);

  constructor(private readonly modules: ModuleRef) {}

  // Without a listener, BullMQ writes a queue's connection errors to
  // console.error, outside the redacting logger. Each worker has its own.
  onModuleInit(): void {
    for (const name of QUEUE_NAMES) {
      this.modules
        .get<Queue>(getQueueToken(name), { strict: false })
        .on('error', (error) => {
          this.logger.error(
            { queue: name, ...providerErrorLog(error) },
            'queue connection error',
          );
        });
    }
  }
}
