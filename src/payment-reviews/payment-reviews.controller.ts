import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { SessionPrincipal } from '../auth/types/session-principal';
import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import {
  ListPaymentReviewsQuery,
  PaymentReviewIdParams,
  PaymentReviewSettlementRequest,
} from './payment-reviews.dto';
import { PaymentReviewsService } from './services/payment-reviews.service';
import type {
  PaymentReviewPageResponse,
  PaymentReviewResponse,
} from './types/payment-reviews.types';

@Controller('payment-reviews')
export class PaymentReviewsController {
  constructor(private readonly reviews: PaymentReviewsService) {}

  @Get()
  @CheckAbilities({ action: 'read', subject: 'StripeWebhookEvent' })
  listPaymentReviews(
    @Query() query: ListPaymentReviewsQuery,
  ): Promise<PaymentReviewPageResponse> {
    return this.reviews.list(query);
  }

  @Get(':paymentReviewId')
  @CheckAbilities({ action: 'read', subject: 'StripeWebhookEvent' })
  getPaymentReview(
    @Param() { paymentReviewId }: PaymentReviewIdParams,
  ): Promise<PaymentReviewResponse> {
    return this.reviews.get(paymentReviewId);
  }

  @Patch(':paymentReviewId')
  @CheckAbilities({ action: 'update', subject: 'StripeWebhookEvent' })
  settlePaymentReview(
    @Param() { paymentReviewId }: PaymentReviewIdParams,
    @Body() input: PaymentReviewSettlementRequest,
    @CurrentUser() user: SessionPrincipal,
  ): Promise<PaymentReviewResponse> {
    return this.reviews.settle(paymentReviewId, input, user);
  }

  @Post(':paymentReviewId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @CheckAbilities({ action: 'update', subject: 'StripeWebhookEvent' })
  retryPaymentReview(
    @Param() { paymentReviewId }: PaymentReviewIdParams,
  ): Promise<void> {
    return this.reviews.retry(paymentReviewId);
  }
}
