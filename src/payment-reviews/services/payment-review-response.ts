import type { Prisma } from '@prisma/client';

import { fromMinorUnits } from '../../common/money/minor-units';
import {
  type EventPayment,
  orderIdOf,
  type PaidEvent,
  paymentOf,
} from '../../payments/services/settlement/event-payment';
import type { PaymentReviewResponse } from '../types/payment-reviews.types';

export const PAYMENT_REVIEW_SELECT = {
  id: true,
  stripeEventId: true,
  orderId: true,
  payload: true,
  errorMessage: true,
  reviewRequiredAt: true,
  reviewSettledAt: true,
  reviewNote: true,
} satisfies Prisma.StripeWebhookEventSelect;

type StoredEvent = Prisma.StripeWebhookEventGetPayload<{
  select: typeof PAYMENT_REVIEW_SELECT;
}>;

export type StoredReview = StoredEvent & { reviewRequiredAt: Date };

export const isInReview = <Event extends Pick<StoredEvent, 'reviewRequiredAt'>>(
  event: Event | null,
): event is Event & { reviewRequiredAt: Date } =>
  Boolean(event?.reviewRequiredAt);

// Another currency may have no cents: 500 yen would read as 5.00. The amount is
// left out then, and Stripe has it.
const amountOf = (
  { cents, currency }: EventPayment,
  storeCurrency: string,
): string | null =>
  cents !== null && currency === storeCurrency.toLowerCase()
    ? fromMinorUnits(cents).toFixed(2)
    : null;

export const paymentReviewResponse = (
  review: StoredReview,
  storeCurrency: string,
): PaymentReviewResponse => {
  const event = review.payload as unknown as PaidEvent;
  const payment = paymentOf(event);

  return {
    id: review.id,
    status: review.reviewSettledAt ? 'settled' : 'open',
    reason: review.errorMessage,
    stripeEventId: review.stripeEventId,
    stripePaymentIntentId: payment.paymentIntentId,
    // The webhook links the event to its order only when it settles it.
    orderId: review.orderId ?? orderIdOf(event),
    buyerEmail: payment.email,
    amount: amountOf(payment, storeCurrency),
    openedAt: review.reviewRequiredAt.toISOString(),
    settledAt: review.reviewSettledAt?.toISOString() ?? null,
    note: review.reviewNote,
  };
};
