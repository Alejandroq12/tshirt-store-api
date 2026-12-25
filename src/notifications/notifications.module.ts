import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';

import type { EnvironmentVariables } from '../config/env.validation';
import { MailModule } from '../mail/mail.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PasswordChangedProducer } from './password-changed/password-changed.producer';
import { PasswordChangedWorker } from './password-changed/password-changed.worker';
import { PaymentLinkSyncProducer } from './payment-link-sync/payment-link-sync.producer';
import { PaymentRefundProducer } from './payment-refund/payment-refund.producer';
import { RefundEmailProducer } from './refund-email/refund-email.producer';
import { RefundEmailWorker } from './refund-email/refund-email.worker';
import { ReconciliationProducer } from './reconciliation/reconciliation.producer';
import { STOCK_NOTIFICATION_QUEUE } from './delivery/stock-notification.queue';
import { PAYMENT_LINK_SYNC_QUEUE } from './payment-link-sync/payment-link-sync.queue';
import { PAYMENT_REFUND_QUEUE } from './payment-refund/payment-refund.queue';
import { REFUND_EMAIL_QUEUE } from './refund-email/refund-email.queue';
import { PASSWORD_CHANGED_QUEUE } from './password-changed/password-changed.queue';
import { RECONCILIATION_QUEUE } from './reconciliation/reconciliation.queue';
import { StockCycleService } from './stock-cycle/stock-cycle.service';
import { StockLedgerService } from './stock-cycle/stock-ledger.service';
import { StockNotificationProducer } from './delivery/stock-notification.producer';
import { StockNotificationWorker } from './delivery/stock-notification.worker';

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
    BullModule.registerQueue(
      { name: STOCK_NOTIFICATION_QUEUE },
      { name: RECONCILIATION_QUEUE },
      { name: PAYMENT_LINK_SYNC_QUEUE },
      { name: PAYMENT_REFUND_QUEUE },
      { name: REFUND_EMAIL_QUEUE },
      { name: PASSWORD_CHANGED_QUEUE },
    ),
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
    PasswordChangedProducer,
    StockNotificationWorker,
    PasswordChangedWorker,
    RefundEmailWorker,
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
    PasswordChangedProducer,
  ],
})
export class NotificationsModule {}
