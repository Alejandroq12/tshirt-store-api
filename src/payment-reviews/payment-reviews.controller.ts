import { Controller, Get, Param, Query } from '@nestjs/common';

import { CheckAbilities } from '../authorization/decorators/check-abilities.decorator';
import {
  ListPaymentReviewsQuery,
  PaymentReviewIdParams,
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
}
