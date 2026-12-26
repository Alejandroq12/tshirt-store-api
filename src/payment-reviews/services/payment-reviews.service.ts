import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, StripeWebhookEvent } from '@prisma/client';

import type { SessionPrincipal } from '../../auth/types/session-principal';
import { pageSize } from '../../common/pagination/page-size';
import type { EnvironmentVariables } from '../../config/env.validation';
import { PaymentRefundProducer } from '../../notifications/payment-refund/payment-refund.producer';
import { ReconciliationProducer } from '../../notifications/reconciliation/reconciliation.producer';
import { providerErrorLog } from '../../logging/provider-error';
import {
  type PaidEvent,
  paymentOf,
} from '../../payments/services/settlement/event-payment';
import { StripeClient } from '../../payments/services/stripe.client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  type ListPaymentReviewsQuery,
  type PaymentReviewSettlementRequest,
  PaymentReviewStatus,
} from '../payment-reviews.dto';
import type {
  PaymentReviewPageResponse,
  PaymentReviewResponse,
} from '../types/payment-reviews.types';
import {
  isInReview,
  PAYMENT_REVIEW_SELECT,
  paymentReviewResponse,
} from './payment-review-response';

const IN_REVIEW = {
  reviewRequiredAt: { not: null },
} satisfies Prisma.StripeWebhookEventWhereInput;

const OPEN_REVIEW = {
  ...IN_REVIEW,
  reviewSettledAt: null,
} satisfies Prisma.StripeWebhookEventWhereInput;

const RETRY_SELECT = {
  id: true,
  payload: true,
  processedAt: true,
  refundedAt: true,
  reviewRequiredAt: true,
  reviewSettledAt: true,
} satisfies Prisma.StripeWebhookEventSelect;

const REVIEWS_WITH = {
  [PaymentReviewStatus.OPEN]: OPEN_REVIEW,
  [PaymentReviewStatus.SETTLED]: {
    ...IN_REVIEW,
    reviewSettledAt: { not: null },
  },
} satisfies Record<PaymentReviewStatus, Prisma.StripeWebhookEventWhereInput>;

@Injectable()
export class PaymentReviewsService {
  private readonly logger = new Logger(PaymentReviewsService.name);
  private readonly currency: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: ReconciliationProducer,
    private readonly refunds: PaymentRefundProducer,
    private readonly stripe: StripeClient,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    this.currency = config.get('STORE_CURRENCY', { infer: true });
  }

  async list({
    limit: requested,
    offset,
    status,
  }: ListPaymentReviewsQuery): Promise<PaymentReviewPageResponse> {
    const limit = pageSize(requested);
    const where = status ? REVIEWS_WITH[status] : IN_REVIEW;
    const [events, total] = await this.prisma.$transaction([
      this.prisma.stripeWebhookEvent.findMany({
        where,
        orderBy: [{ reviewRequiredAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        select: PAYMENT_REVIEW_SELECT,
      }),
      this.prisma.stripeWebhookEvent.count({ where }),
    ]);

    return {
      items: events
        .filter(isInReview)
        .map((review) => paymentReviewResponse(review, this.currency)),
      pagination: { limit, offset, total },
    };
  }

  async get(id: string): Promise<PaymentReviewResponse> {
    const review = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id },
      select: PAYMENT_REVIEW_SELECT,
    });
    if (!isInReview(review)) throw new NotFoundException();

    return paymentReviewResponse(review, this.currency);
  }

  // One guarded write, so of several managers at once one settles the review.
  async settle(
    id: string,
    { note }: PaymentReviewSettlementRequest,
    manager: SessionPrincipal,
  ): Promise<PaymentReviewResponse> {
    const { count } = await this.prisma.stripeWebhookEvent.updateMany({
      where: { id, ...OPEN_REVIEW },
      data: {
        reviewSettledAt: new Date(),
        reviewSettledBy: manager.id,
        reviewNote: note,
      },
    });
    const review = await this.get(id);
    if (count === 0) throw new ConflictException();

    return review;
  }

  // Clears the mark in one guarded write, so a settlement and a retry never both
  // win. The scan enqueues the event again if the job added here is lost.
  async retry(id: string): Promise<void> {
    const event = await this.prisma.stripeWebhookEvent.findUnique({
      where: { id },
      select: RETRY_SELECT,
    });
    if (!isInReview(event)) throw new NotFoundException();
    // A finished refund the bank sent back: asking for it again pays nothing.
    if (event.reviewSettledAt || event.refundedAt)
      throw new ConflictException();
    if (!event.processedAt) await this.requireUnreturned(event);

    const { count } = await this.prisma.stripeWebhookEvent.updateMany({
      where: { id, ...OPEN_REVIEW },
      data: { reviewRequiredAt: null },
    });
    if (count === 0) {
      // Not found when another retry took it out of review meanwhile.
      await this.get(id);
      throw new ConflictException();
    }

    // A payment is marked processed when it is settled, so what failed on a
    // processed event is its refund.
    if (event.processedAt) await this.refunds.enqueue([id]);
    else await this.payments.enqueueStripeEvents([id]);
  }

  // A payment refunded by hand in Stripe would become a paid order. Asked before
  // the mark is cleared, so a Stripe outage changes nothing.
  private async requireUnreturned({
    id,
    payload,
  }: Pick<StripeWebhookEvent, 'id' | 'payload'>): Promise<void> {
    const { paymentIntentId } = paymentOf(payload as unknown as PaidEvent);
    if (!paymentIntentId) return;

    let refunded: boolean;
    try {
      refunded = await this.stripe.isPaymentRefunded(paymentIntentId);
    } catch (error) {
      this.logger.warn(
        { eventId: id, ...providerErrorLog(error) },
        'Stripe did not say whether the payment was refunded',
      );
      throw new BadGatewayException();
    }
    if (refunded) throw new ConflictException();
  }
}
