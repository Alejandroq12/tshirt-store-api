import { Body, Controller, Post } from '@nestjs/common';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import { PaymentIntentCreateRequest } from './payments.dto';
import { PaymentIntentsService } from './services/intents/payment-intents.service';
import type { PaymentIntentResponse } from './types/payments.types';

@Controller('payment-intents')
export class PaymentIntentsController {
  constructor(private readonly intents: PaymentIntentsService) {}

  @Post()
  @CheckAbilities({ action: 'create', subject: 'PaymentIntent' })
  createPaymentIntent(
    @Body() input: PaymentIntentCreateRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<PaymentIntentResponse> {
    return this.intents.create(input, user);
  }
}
