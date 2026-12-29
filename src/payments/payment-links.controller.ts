import { Body, Controller, Get, Post, Query } from '@nestjs/common';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import {
  ListPaymentLinksQuery,
  PaymentLinkCreateRequest,
} from './payments.dto';
import { PaymentLinksService } from './services/links/payment-links.service';
import type {
  PaymentLinkPageResponse,
  PaymentLinkResponse,
} from './types/payments.types';

@Controller('payment-links')
export class PaymentLinksController {
  constructor(private readonly links: PaymentLinksService) {}

  @Get()
  @CheckAbilities({ action: 'read', subject: 'PaymentLink' })
  listPaymentLinks(
    @Query() query: ListPaymentLinksQuery,
  ): Promise<PaymentLinkPageResponse> {
    return this.links.list(query);
  }

  @Post()
  @CheckAbilities({ action: 'create', subject: 'PaymentLink' })
  createPaymentLink(
    @Body() input: PaymentLinkCreateRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<PaymentLinkResponse> {
    return this.links.create(input, user);
  }
}
