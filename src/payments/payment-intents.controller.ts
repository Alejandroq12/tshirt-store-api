import { Body, Controller, HttpStatus, Post, Res } from '@nestjs/common';
import type { Response } from 'express';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import { RateLimit } from '../security/rate-limits';
import { PaymentIntentCreateRequest } from './payments.dto';
import { PaymentIntentsService } from './services/intents/payment-intents.service';
import type { PaymentIntentResponse } from './types/payments.types';

@Controller('payment-intents')
export class PaymentIntentsController {
  constructor(private readonly intents: PaymentIntentsService) {}

  @Post()
  @RateLimit('payment')
  @CheckAbilities({ action: 'create', subject: 'PaymentIntent' })
  async createPaymentIntent(
    @Body() input: PaymentIntentCreateRequest,
    @CurrentUser() user: SessionPrincipal,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PaymentIntentResponse> {
    const { intent, created } = await this.intents.create(input, user);
    response.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return intent;
  }
}
