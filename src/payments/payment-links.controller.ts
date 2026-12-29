import { Body, Controller, Post } from '@nestjs/common';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import { PaymentLinkCreateRequest } from './payments.dto';
import { PaymentLinksService } from './services/links/payment-links.service';
import type { PaymentLinkResponse } from './types/payments.types';

@Controller('payment-links')
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinksService) {}

  @Post()
  @CheckAbilities({ action: 'create', subject: 'PaymentLink' })
  createPaymentLink(
    @Body() input: PaymentLinkCreateRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<PaymentLinkResponse> {
    return this.links.create(input, user);
  }
}
