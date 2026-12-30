import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';

import type { SessionPrincipal } from '../auth/types/session-principal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import { RateLimit } from '../security/rate-limits';
import {
  ListPaymentLinksQuery,
  PaymentLinkCreateRequest,
  PaymentLinkIdParams,
  PaymentLinkUpdateRequest,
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
  @RateLimit('payment')
  @CheckAbilities({ action: 'create', subject: 'PaymentLink' })
  createPaymentLink(
    @Body() input: PaymentLinkCreateRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<PaymentLinkResponse> {
    return this.links.create(input, user);
  }

  @Patch(':paymentLinkId')
  @CheckAbilities({ action: 'update', subject: 'PaymentLink' })
  updatePaymentLink(
    @Param() { paymentLinkId }: PaymentLinkIdParams,
    @Body() input: PaymentLinkUpdateRequest,
  ): Promise<PaymentLinkResponse> {
    return this.links.update(paymentLinkId, input);
  }
}
