import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import { AuthorizationModule } from '../authorization/authorization.module';
import { CaslAbilityFactory } from '../authorization/casl-ability.factory';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentReviewsController } from './payment-reviews.controller';
import { PaymentReviewsService } from './services/payment-reviews.service';

// A payment in review is the stored Stripe event that could not be settled.
@Injectable()
class PaymentReviewsAbilityRegistrar implements OnModuleInit {
  constructor(private readonly abilities: CaslAbilityFactory) {}

  onModuleInit(): void {
    this.abilities.register((user, { can }) => {
      if (user.role !== UserRole.MANAGER) return;
      can('read', 'StripeWebhookEvent');
      can('update', 'StripeWebhookEvent');
    });
  }
}

@Module({
  imports: [
    AuthorizationModule,
    NotificationsModule,
    PaymentsModule,
    PrismaModule,
  ],
  controllers: [PaymentReviewsController],
  providers: [PaymentReviewsService, PaymentReviewsAbilityRegistrar],
})
export class PaymentReviewsModule {}
