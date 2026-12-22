import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';

import type { EnvironmentVariables } from '../config/env.validation';
import { MailModule } from '../mail/mail.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentLinkSyncProducer } from './payment-link-sync/payment-link-sync.producer';
import { ReconciliationProducer } from './reconciliation/reconciliation.producer';
import {
  PAYMENT_LINK_SYNC_QUEUE,
  RECONCILIATION_QUEUE,
  STOCK_NOTIFICATION_QUEUE,
} from './stock-notification.queue';
import { StockCycleService } from './stock-cycle/stock-cycle.service';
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
    ),
    PrismaModule,
    MailModule,
  ],
  providers: [
    StockCycleService,
    StockNotificationProducer,
    ReconciliationProducer,
    PaymentLinkSyncProducer,
    StockNotificationWorker,
  ],
  exports: [
    BullModule,
    StockCycleService,
    StockNotificationProducer,
    ReconciliationProducer,
    PaymentLinkSyncProducer,
  ],
})
export class NotificationsModule {}
