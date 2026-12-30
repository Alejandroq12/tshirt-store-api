import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import { AuthorizationModule } from '../authorization/authorization.module';
import { CaslAbilityFactory } from '../authorization/casl-ability.factory';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentLinkSyncWorker } from '../notifications/payment-link-sync/payment-link-sync.worker';
import { PaymentRefundWorker } from '../notifications/payment-refund/payment-refund.worker';
import { ReconciliationWorker } from '../notifications/reconciliation/reconciliation.worker';
import { PrismaModule } from '../prisma/prisma.module';
import { RateLimitModule } from '../security/rate-limit.module';
import { PaymentIntentsController } from './payment-intents.controller';
import { PaymentLinksController } from './payment-links.controller';
import { PaymentLinkAvailabilityService } from './services/payment-link-availability.service';
import { PaymentIntentsService } from './services/intents/payment-intents.service';
import { PaymentLinkRefreshService } from './services/links/payment-link-refresh.service';
import { PaymentLinksService } from './services/links/payment-links.service';
import { OrderRefundService } from './services/settlement/order-refund.service';
import { PaidStockService } from './services/settlement/paid-stock.service';
import { PaymentIntentSettlementService } from './services/settlement/payment-intent-settlement.service';
import { PaymentLinkSettlementService } from './services/settlement/payment-link-settlement.service';
import { StripeWebhookController } from './stripe-webhook.controller';
import { StripeWebhookService } from './services/stripe-webhook.service';
import { StripeClient } from './services/stripe.client';

@Injectable()
class PaymentsAbilityRegistrar implements OnModuleInit {
  constructor(private readonly abilities: CaslAbilityFactory) {}

  onModuleInit(): void {
    this.abilities.register((user, { can }) => {
      if (user.role === UserRole.CLIENT) can('create', 'PaymentIntent');
      if (user.role !== UserRole.MANAGER) return;
      can('create', 'PaymentLink');
      can('read', 'PaymentLink');
      can('update', 'PaymentLink');
    });
  }
}

@Module({
  imports: [
    AuthorizationModule,
    NotificationsModule,
    PrismaModule,
    RateLimitModule,
  ],
  controllers: [
    PaymentLinksController,
    PaymentIntentsController,
    StripeWebhookController,
  ],
  providers: [
    PaymentIntentsService,
    PaymentLinksService,
    PaymentLinkRefreshService,
    PaymentLinkAvailabilityService,
    StripeWebhookService,
    PaidStockService,
    OrderRefundService,
    PaymentIntentSettlementService,
    PaymentLinkSettlementService,
    StripeClient,
    ReconciliationWorker,
    PaymentLinkSyncWorker,
    PaymentRefundWorker,
    PaymentsAbilityRegistrar,
  ],
  exports: [
    OrderRefundService,
    PaymentLinkRefreshService,
    StripeClient,
    StripeWebhookService,
  ],
})
export class PaymentsModule {}
