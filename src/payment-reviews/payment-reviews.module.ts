import { Injectable, Module, OnModuleInit } from '@nestjs/common';
import { UserRole } from '@prisma/client';

import { AuthorizationModule } from '../authorization/authorization.module';
import { CaslAbilityFactory } from '../authorization/casl-ability.factory';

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
  imports: [AuthorizationModule],
  providers: [PaymentReviewsAbilityRegistrar],
})
export class PaymentReviewsModule {}
